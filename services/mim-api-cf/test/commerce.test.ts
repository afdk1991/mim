/**
 * 交易域测试（Cloudflare 版，阶段 4）。
 *
 * 夹具口径：内存库复用 Node 版 schema.sql + schema.d/*.sql 建表；测试自行 INSERT 最小夹具。
 * 覆盖：
 *   - 匿名购物车 401；加购 → 改量 → 删除
 *   - 下单金额服务端重算（客户端传入价格被忽略）
 *   - 订单归属隔离（他人 404）；取消状态机（pending 可取消，再取消 409）
 *   - 余额不足提现 400 WALLET_INSUFFICIENT；足额提现落 pending
 *   - 渠道未配置标注 enabled:false；支付意图 unavailable 且不伪造 pay_url
 *   - 幂等键重复返回同一订单；同键异体 409
 *   - 无钱包行零值返回且不建行；购物车下单后清车；订单列表归属隔离
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import type Database from 'better-sqlite3'; // 同步 SQLite 类型（夹具写库用）
import { call, createSqlite } from './support.js'; // 内存库 + 请求简写

const ISO = '2026-11-03T00:00:00.000Z'; // 夹具统一时间戳

/** 构造 JSON 请求体（可附加幂等键等头） */
function json(body: unknown, extraHeaders: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST', // 统一按 POST 提交
    headers: { 'content-type': 'application/json', ...extraHeaders }, // 默认 JSON 头 + 附加头
    body: JSON.stringify(body), // 请求体序列化
  };
}

/** 注册用户并返回会话（含 access_token 与 user.id） */
async function registerUser(db: Database.Database, phone: string, name = '测试用户'): Promise<{ access_token: string; user: { id: string } }> {
  const res = await call(
    db, // 内存库实例
    '/api/v1/auth/register', // 注册端点
    json({ region: 'cn', identifier: phone, password: 'Mim12345', display_name: name }), // 手机号 + 口令 + 昵称
    { MIM_REGISTRATION_ENABLED: '1' }, // 本用例显式开启注册开关
  );
  expect(res.status).toBe(201); // 注册开关开启时建号成功
  return res.body; // 回传会话体
}

/** 登录态请求头（可附加幂等键等） */
function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra }; // 令牌 + JSON 头
}

/** 插入在售商城商品（virtual_auto，库存充足） */
function insertProduct(db: Database.Database, code: string, name: string, priceCents: number, stock = 100): void {
  db.prepare(
    `INSERT INTO shop_products (id, code, name, kind, price_cents, cover_url, stock, delivery_note, status, sort_order, created_at)
     VALUES (?, ?, ?, 'virtual_auto', ?, NULL, ?, '', 'active', 0, ?)`, // 虚拟自动发货商品
  ).run(`sp-${code}`, code, name, priceCents, stock, ISO); // 主键按 code 派生，避免重复
}

/** 写入钱包行（余额 / 可提现，单位分）；无行即零值口径 */
function insertWallet(db: Database.Database, userId: string, balanceCents: number, withdrawableCents: number): void {
  db.prepare(
    'INSERT INTO wallets (user_id, balance_cents, withdrawable_cents, points, updated_at) VALUES (?, ?, ?, 0, ?)', // 积分固定 0
  ).run(userId, balanceCents, withdrawableCents, ISO); // 绑定用户与金额
}

/** 直购下单：返回订单响应体（登录态） */
async function placeOrder(db: Database.Database, token: string, items: Array<{ product_code: string; quantity: number }>, idemKey?: string) {
  const headers: Record<string, string> = idemKey ? { 'idempotency-key': idemKey } : {}; // 可选幂等键
  return call(db, '/api/v1/commerce/orders', {
    method: 'POST', // 下单走 POST
    headers: authHeaders(token, headers), // 登录态 + 幂等头
    body: JSON.stringify({ items }), // 只传商品与数量，不传金额
  });
}

describe('交易域：购物车', () => {
  it('匿名 GET /cart 返回 401', async () => {
    const db = createSqlite(); // 空库
    const res = await call(db, '/api/v1/cart'); // 无令牌
    expect(res.status).toBe(401); // 个人购物车必须登录
  });

  it('加购 → 改量 → 删除：小计随数量重算', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001001'); // 建一个登录用户
    insertProduct(db, 'demo', '演示商品', 1000); // 单价 10.00 元

    const add = await call(db, '/api/v1/cart/items', {
      method: 'POST', // 加购
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ product_code: 'demo', quantity: 2 }), // 数量 2
    });
    expect(add.status).toBe(201); // 新增购物车行返回 201
    expect(add.body.item.quantity).toBe(2); // 数量写入正确
    expect(add.body.item.subtotal_cents).toBe(2000); // 1000 × 2

    const itemId = add.body.item.id; // 记下购物车行 ID
    const patch = await call(db, `/api/v1/cart/items/${itemId}`, {
      method: 'PATCH', // 改量
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ quantity: 3 }), // 改为 3
    });
    expect(patch.status).toBe(200); // 改量成功
    expect(patch.body.item.quantity).toBe(3); // 数量已更新
    expect(patch.body.item.subtotal_cents).toBe(3000); // 1000 × 3

    const del = await call(db, `/api/v1/cart/items/${itemId}`, {
      method: 'DELETE', // 删除该行
      headers: authHeaders(session.access_token), // 登录态
    });
    expect(del.status).toBe(200); // 删除成功
    expect(del.body.cart.items).toHaveLength(0); // 删除后空车
  });
});

describe('交易域：订单', () => {
  it('下单金额服务端重算：客户端传入价格被忽略', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001002'); // 建号
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    const res = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 下单
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ items: [{ product_code: 'p1', quantity: 2 }], amount_cents: 99999 }), // 恶意传入 99999 分
    });
    expect(res.status).toBe(201); // 下单成功
    expect(res.body.order.total_cents).toBe(2000); // 1000 × 2，不接受 99999
    expect(res.body.order.payable_cents).toBe(2000); // 应付等于服务端重算金额
    expect(res.body.order.items[0].unit_price_cents).toBe(1000); // 单价取库内值
    expect(res.body.order.items[0].subtotal_cents).toBe(2000); // 行小计取库内值
  });

  it('订单归属隔离：他人取详情 404，本人可读', async () => {
    const db = createSqlite(); // 空库
    const alice = await registerUser(db, '13800001003', '爱丽丝'); // 下单人
    const bob = await registerUser(db, '13800001004', '鲍勃'); // 旁观者
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    const order = await placeOrder(db, alice.access_token, [{ product_code: 'p1', quantity: 1 }]); // 爱丽丝下单
    expect(order.status).toBe(201); // 下单成功
    const orderId = order.body.order.id; // 订单 ID

    const byBob = await call(db, `/api/v1/commerce/orders/${orderId}`, {
      method: 'GET', // 鲍勃读详情
      headers: authHeaders(bob.access_token), // 鲍勃登录态
    });
    expect(byBob.status).toBe(404); // 越权不泄露存在性

    const byAlice = await call(db, `/api/v1/commerce/orders/${orderId}`, {
      method: 'GET', // 本人读详情
      headers: authHeaders(alice.access_token), // 爱丽丝登录态
    });
    expect(byAlice.status).toBe(200); // 本人可读
    expect(byAlice.body.order.id).toBe(orderId); // 读到同一订单
  });

  it('取消状态机：pending 可取消，再取消 409', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001005'); // 建号
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    const order = await placeOrder(db, session.access_token, [{ product_code: 'p1', quantity: 1 }]); // 下单得 pending
    const orderId = order.body.order.id; // 订单 ID

    const cancel = await call(db, `/api/v1/commerce/orders/${orderId}/cancel`, {
      method: 'POST', // 首次取消
      headers: authHeaders(session.access_token), // 登录态
    });
    expect(cancel.status).toBe(200); // 取消成功
    expect(cancel.body.status).toBe('cancelled'); // 状态落到 cancelled

    const again = await call(db, `/api/v1/commerce/orders/${orderId}/cancel`, {
      method: 'POST', // 二次取消
      headers: authHeaders(session.access_token), // 登录态
    });
    expect(again.status).toBe(409); // 非 pending 不可取消
    expect(again.body.code).toBe('CONFLICT'); // 冲突错误码
  });

  it('购物车下单后清车；订单列表按归属隔离', async () => {
    const db = createSqlite(); // 空库
    const alice = await registerUser(db, '13800001006', '爱丽丝'); // 下单人
    const bob = await registerUser(db, '13800001007', '鲍勃'); // 旁观者
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    await call(db, '/api/v1/cart/items', {
      method: 'POST', // 先加购
      headers: authHeaders(alice.access_token), // 爱丽丝登录态
      body: JSON.stringify({ product_code: 'p1', quantity: 1 }), // 数量 1
    });
    const order = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 再由购物车结算
      headers: authHeaders(alice.access_token), // 爱丽丝登录态
      body: JSON.stringify({}), // 未直购：取购物车选中行
    });
    expect(order.status).toBe(201); // 结算成功

    const cart = await call(db, '/api/v1/cart', { method: 'GET', headers: authHeaders(alice.access_token) }); // 回读购物车
    expect(cart.body.items).toHaveLength(0); // 下单消费选中行

    const aliceList = await call(db, '/api/v1/commerce/orders', { method: 'GET', headers: authHeaders(alice.access_token) }); // 爱丽丝订单列表
    expect(aliceList.body.total).toBe(1); // 本人 1 单
    const bobList = await call(db, '/api/v1/commerce/orders', { method: 'GET', headers: authHeaders(bob.access_token) }); // 鲍勃订单列表
    expect(bobList.body.total).toBe(0); // 他人订单不可见
  });
});

describe('交易域：钱包与提现', () => {
  it('无钱包行 GET /wallet 返回零值且不建行', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001008'); // 建号但不建钱包行
    const res = await call(db, '/api/v1/wallet', { method: 'GET', headers: authHeaders(session.access_token) }); // 读钱包
    expect(res.status).toBe(200); // 无行也返回 200
    expect(res.body.balance_cents).toBe(0); // 余额零值
    expect(res.body.withdrawable_cents).toBe(0); // 可提现零值
    expect(res.body.reserved_cents).toBe(0); // 冻结零值
    expect(res.body.available_cents).toBe(0); // 可用零值
    expect(res.body.transactions).toHaveLength(0); // 流水为空
    const row = db.prepare('SELECT 1 AS ok FROM wallets WHERE user_id = ?').get(session.user.id); // 确认未建行
    expect(row).toBeUndefined(); // 读操作用户不建行
  });

  it('余额不足提现：400 WALLET_INSUFFICIENT，不落申请', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001009'); // 建号
    insertWallet(db, session.user.id, 500, 500); // 余额 5.00 元

    const res = await call(db, '/api/v1/wallet/withdrawals', {
      method: 'POST', // 申请提现
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ amount_cents: 2000, method: 'alipay', account_name: '张三', account_no: '6222000000000000' }), // 申请 20 元 > 余额
    });
    expect(res.status).toBe(400); // 余额不足拒绝
    expect(res.body.details.reason).toBe('WALLET_INSUFFICIENT'); // 具体原因码

    const list = await call(db, '/api/v1/wallet/withdrawals', { method: 'GET', headers: authHeaders(session.access_token) }); // 回读申请列表
    expect(list.body.items).toHaveLength(0); // 余额不足不落 pending 申请
  });

  it('足额提现落 pending 申请', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001010'); // 建号
    insertWallet(db, session.user.id, 5000, 5000); // 可提现 50.00 元

    const res = await call(db, '/api/v1/wallet/withdrawals', {
      method: 'POST', // 申请提现
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ amount_cents: 2000, method: 'alipay', account_name: '张三', account_no: '6222000000000000' }), // 申请 20 元
    });
    expect(res.status).toBe(201); // 建单成功
    expect(res.body.request.status).toBe('pending'); // 落 pending 待审
    expect(res.body.request.amount_cents).toBe(2000); // 金额不丢失

    const list = await call(db, '/api/v1/wallet/withdrawals', { method: 'GET', headers: authHeaders(session.access_token) }); // 回读列表
    expect(list.body.items).toHaveLength(1); // 落了一条申请
    expect(list.body.items[0].status).toBe('pending'); // 状态 pending
    expect(list.body.min_withdraw_cents).toBe(1000); // 最低提现门槛 10 元
  });
});

describe('交易域：支付渠道与意图', () => {
  it('渠道矩阵：未配置渠道 enabled:false 并给出原因，人工线可用', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001011'); // 建号
    const res = await call(db, '/api/v1/payments/channels', { method: 'GET', headers: authHeaders(session.access_token) }); // 读渠道矩阵
    expect(res.status).toBe(200); // 读成功
    const byId = Object.fromEntries(res.body.channels.map((ch: { id: string }) => [ch.id, ch])); // 按 id 建索引
    expect(byId.manual.enabled).toBe(true); // 人工转账始终可用
    expect(byId.alipay.enabled).toBe(false); // 缺凭证
    expect(byId.wechat.enabled).toBe(false); // 微信同样缺凭证
    expect(byId.sandbox.enabled).toBe(false); // 沙箱渠道未开
    expect(String(byId.alipay.note)).toContain('缺'); // 未配置原因可见
  });

  it('渠道未接入：支付意图 status unavailable，不落库且不伪造 pay_url', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001012'); // 建号
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元
    const order = await placeOrder(db, session.access_token, [{ product_code: 'p1', quantity: 1 }]); // 先下单
    const orderId = order.body.order.id; // 订单 ID

    const res = await call(db, '/api/v1/payments/intents', {
      method: 'POST', // 发起支付意图
      headers: authHeaders(session.access_token), // 登录态
      body: JSON.stringify({ purpose: 'shop_order', ref_id: orderId, provider: 'alipay' }), // 用未接入的支付宝渠道
    });
    expect(res.status).toBe(200); // 请求本身成功返回
    expect(res.body.status).toBe('unavailable'); // 状态明确不可用
    expect(res.body.intent).toBeNull(); // 不返回意图对象
    expect(res.body).not.toHaveProperty('pay_url'); // 不伪造支付链接
    expect(String(res.body.reason)).toContain('缺'); // 给出缺凭证原因

    const pending = db.prepare('SELECT COUNT(*) AS n FROM payment_intents WHERE user_id = ?').get(session.user.id) as { n: number }; // 统计意图行
    expect(pending.n).toBe(0); // 未接入渠道不落意图行
  });
});

describe('交易域：幂等键', () => {
  it('同键同体重复下单：返回同一订单', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001013'); // 建号
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    const first = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 首次下单
      headers: authHeaders(session.access_token, { 'idempotency-key': 'order-k1' }), // 带幂等键
      body: JSON.stringify({ items: [{ product_code: 'p1', quantity: 1 }] }), // 商品与数量
    });
    expect(first.status).toBe(201); // 首次建单
    const second = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 同键重放
      headers: authHeaders(session.access_token, { 'idempotency-key': 'order-k1' }), // 同一幂等键
      body: JSON.stringify({ items: [{ product_code: 'p1', quantity: 1 }] }), // 同体
    });
    expect(second.status).toBe(201); // 重放仍返回 201
    expect(second.body.order.id).toBe(first.body.order.id); // 回放首次结果
  });

  it('同键异体：409 IDEMPOTENCY_CONFLICT', async () => {
    const db = createSqlite(); // 空库
    const session = await registerUser(db, '13800001014'); // 建号
    insertProduct(db, 'p1', '商品一', 1000); // 单价 10.00 元

    const first = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 首次下单
      headers: authHeaders(session.access_token, { 'idempotency-key': 'order-k2' }), // 幂等键 k2
      body: JSON.stringify({ items: [{ product_code: 'p1', quantity: 1 }] }), // 数量 1
    });
    expect(first.status).toBe(201); // 首次建单

    const second = await call(db, '/api/v1/commerce/orders', {
      method: 'POST', // 同键再下单
      headers: authHeaders(session.access_token, { 'idempotency-key': 'order-k2' }), // 同一幂等键
      body: JSON.stringify({ items: [{ product_code: 'p1', quantity: 2 }] }), // 同键不同参
    });
    expect(second.status).toBe(409); // 冲突拒绝
    expect(second.body.code).toBe('IDEMPOTENCY_CONFLICT'); // 冲突错误码
  });
});
