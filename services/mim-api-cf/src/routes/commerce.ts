/**
 * 交易域（阶段 4）：购物车 / 订单 / 钱包 / 支付意图，Hono + D1 异步版。
 *
 * 与 Node 版 `routes/orders.ts`、`routes/wallet-withdrawals.ts`、`routes/payments.ts`、
 * `routes/community.ts` 商城下单写路径的口径对齐，运行期差异：
 *   - Express 5 换 Hono；better-sqlite3 同步 API 换 D1 异步助手（one/many/exec/batch/stmt）；
 *   - 金额一律整数分，单价与合计全部由服务端按 `shop_products` 重算，不接受客户端传入价格；
 *   - 订单 / 支付详情按 user_id 归属校验，越权统一 404，不泄露资源存在性；
 *   - 购物车表 `cart_items` 为 CF 版新增（Node 版购物车留在前端本地），首访懒建表，幂等可重复执行。
 *
 * 本文件明确不实现：
 *   - `POST /payments/:channel/notify`：渠道异步通知需真实商户密钥做 RSA2 / HMAC 验签，
 *     免费 Workers 阶段不接入，回调入口留待后续阶段；
 *   - 后台审核 / 驳回 / 打款 / 分成结算：属 admin 权限线，不在用户侧交易域范围；
 *   - 积分抵扣、优惠码、推广分成：本阶段订单先按原价下单，优惠链路后续阶段补齐。
 */

import { Hono } from 'hono'; // 路由容器
import type { Context } from 'hono'; // 上下文类型
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常 + uuidv7 发号
import { one, many, exec, batch, stmt, type Db } from '../db.js'; // D1 异步数据访问助手
import { sha256Hex } from '../auth.js'; // 幂等请求指纹
import type { AppEnv, AuthUser, Bindings } from '../types.js'; // 绑定与用户视图

/** 宽表行视图 */
type Row = Record<string, unknown>;

/** 单笔提现最低额度（分，与 Node 版 MIN_WITHDRAW_CENTS 同口径） */
const MIN_WITHDRAW_CENTS = 1000;

/** 提现收款方式白名单（与 Node 版 WITHDRAW_METHODS 一致） */
const WITHDRAW_METHODS = ['alipay', 'wechat', 'bank'] as const;

/** 支付渠道白名单（与 Node 版 PayProvider 一致） */
const PAY_PROVIDERS = ['alipay', 'wechat', 'manual', 'sandbox'] as const;

/** 渠道元数据条目：前端据此置灰与展示说明，绝不回传密钥 */
interface ChannelMeta {
  id: string; // 渠道标识
  label: string; // 展示名
  enabled: boolean; // 是否对外可用（未配置即关闭，绝不伪造已启用）
  configured: boolean; // 凭证是否齐全
  methods: Array<'order' | 'notify' | 'refund' | 'offline_confirm'>; // 支持的能力点
  note: string; // 未配置时给出缺变量说明
}

/** 当前 UTC 时间（ISO-8601，与全库时间口径一致） */
function now(): string {
  return new Date().toISOString();
}

/** 解析 JSON 请求体：非法 / 非对象抛 400 VALIDATION_FAILED */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json(); // 读取 JSON
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>; // 对象即接受
  } catch {
    /* 落到下方统一报错 */
  }
  throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象'); // 400 信封
}

/** 取登录用户；门禁已保证写操作登录，个人读路径在此兜底 401 */
function requireUser(c: Context<AppEnv>): AuthUser {
  const user = c.get('user'); // 上下文用户视图
  if (!user) throw new AppError('AUTH_UNAUTHORIZED', '缺少登录凭证'); // 未登录直接中断
  return user;
}

/** 整数分钳制：非整数 / 非正数抛 400，杜绝浮点与负数量 */
function assertPositiveInt(value: unknown, field: string): number {
  const n = Number(value); // 归一化数字
  if (!Number.isInteger(n) || n <= 0) {
    throw new AppError('VALIDATION_FAILED', `${field}必须为正整数（单位：分）`, { field }); // 400
  }
  return n; // 合法值返回
}

/** 懒建购物车表：CF 版新增表，D1 与本地替身库均以 CREATE IF NOT EXISTS 幂等创建 */
async function ensureCartTable(db: Db): Promise<void> {
  await exec(
    db,
    `CREATE TABLE IF NOT EXISTS cart_items (
       id              TEXT PRIMARY KEY,
       user_id         TEXT NOT NULL REFERENCES users(id),
       product_id      TEXT NOT NULL,
       product_code    TEXT NOT NULL,
       title           TEXT NOT NULL DEFAULT '',
       quantity        INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
       selected        INTEGER NOT NULL DEFAULT 1 CHECK (selected IN (0, 1)),
       unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_cents >= 0),
       created_at      TEXT NOT NULL,
       updated_at      TEXT NOT NULL
     )`, // 购物车行：价格 / 名称为加购时快照，订单明细另存下单快照
  );
  await exec(db, 'CREATE INDEX IF NOT EXISTS idx_cart_items_user ON cart_items(user_id, created_at)'); // 按用户取购物车
}

/** 渠道矩阵：既有四渠道配置判定，口径与 Node 版 payments/registry.ts legacyChannels 一致 */
function channelMetas(env: Bindings): ChannelMeta[] {
  const hasAlipay = !!(env.MIM_ALIPAY_APP_ID && env.MIM_ALIPAY_PRIVATE_KEY); // 支付宝双凭证齐全
  const hasWechat = !!(
    env.MIM_WECHAT_APP_ID && // 微信 AppID
    env.MIM_WECHAT_MCH_ID && // 商户号
    env.MIM_WECHAT_API_V3_KEY && // APIv3 密钥
    env.MIM_WECHAT_SERIAL_NO && // 商户证书序列号
    env.MIM_WECHAT_PRIVATE_KEY && // 商户私钥
    env.MIM_WECHAT_NOTIFY_URL && // 回调地址
    env.MIM_WECHAT_PLATFORM_PUBLIC_KEY // 微信平台公钥
  );
  const sandboxOn = env.MIM_PAYMENT_SANDBOX === '1'; // 沙箱仅开关开启时可用
  return [
    {
      id: 'manual', // 人工转账始终可用
      label: '人工转账 / 线下收款',
      enabled: true,
      configured: true,
      methods: ['offline_confirm'],
      note: '展示收款说明，运营核对到账后手动履约',
    },
    {
      id: 'alipay', // 支付宝当面付
      label: '支付宝当面付',
      enabled: hasAlipay,
      configured: hasAlipay,
      methods: ['order', 'notify', 'refund'],
      note: hasAlipay ? '已配置，可生成扫码订单' : '缺 MIM_ALIPAY_APP_ID / MIM_ALIPAY_PRIVATE_KEY',
    },
    {
      id: 'wechat', // 微信 Native 支付
      label: '微信企业支付（Native）',
      enabled: hasWechat,
      configured: hasWechat,
      methods: ['order', 'notify', 'refund'],
      note: hasWechat ? '已配置，可生成扫码订单并接收回调' : '缺 AppID / 商户号 / APIv3 密钥 / 证书私钥 / 回调地址 / 平台公钥',
    },
    {
      id: 'sandbox', // 沙箱测试渠道
      label: '沙箱支付（仅测试）',
      enabled: sandboxOn,
      configured: sandboxOn,
      methods: ['order', 'notify'],
      note: '仅当 MIM_PAYMENT_SANDBOX=1 时可用',
    },
  ];
}

/** 按渠道标识取元数据；未列入白名单返回 null */
function channelById(metas: ChannelMeta[], provider: string): ChannelMeta | null {
  return metas.find((m) => m.id === provider) ?? null;
}

// ===== 幂等会话（与 Node 版 idempotency 中间件同口径：同键同体回放、同键异体 409） =====

/** 幂等会话：占位 → 成功落库 / 失败让位；表不存在时降级为不幂等 */
interface IdemSession {
  replay: { status: number; body: unknown } | null; // 命中首次响应则回放
  save: (status: number, body: unknown) => Promise<void>; // 成功响应回写幂等表
  abandon: () => Promise<void>; // 失败时删除占位行，允许修正后同键重试
}

/**
 * 打开幂等会话。
 * 表缺失 / 查询报错时降级为普通请求（不幂等），避免边缘库缺表阻断下单；
 * 已存在记录先比对请求指纹：异体 409，处理中 409，同体回放首次成功响应。
 */
async function openIdempotency(
  c: Context<AppEnv>,
  userId: string,
  body: Record<string, unknown>,
): Promise<IdemSession> {
  const key = (c.req.header('idempotency-key') ?? '').trim(); // 取客户端幂等键
  const db = c.env.MIM_DB; // D1 句柄
  const method = c.req.method; // 请求方法
  const path = new URL(c.req.url).pathname; // 请求路径
  const requestHash = await sha256Hex(`${method} ${path} ${JSON.stringify(body ?? null)}`); // 方法+路径+请求体指纹

  const noop = async (): Promise<void> => undefined; // 降级 / 空操作占位
  if (!key) return { replay: null, save: noop, abandon: noop }; // 未带键：不启用幂等

  // 探测幂等表是否存在；缺表时整段降级，不阻断业务
  let available = true;
  try {
    await one(db, 'SELECT 1 AS ok FROM idempotency_keys LIMIT 1'); // 探针：能查到即表存在
  } catch {
    available = false; // 表不存在 / 不可用：降级不幂等
  }
  if (!available) return { replay: null, save: noop, abandon: noop };

  const existing = await one<Row>(db, 'SELECT * FROM idempotency_keys WHERE key = ? AND user_id = ?', [key, userId]); // 键 + 用户双条件隔离
  if (existing) {
    if (existing.request_hash !== requestHash) {
      throw new AppError('IDEMPOTENCY_CONFLICT', '同一 Idempotency-Key 被用于不同请求内容'); // 409 异体冲突
    }
    if (existing.response_status === null || existing.response_body === null) {
      throw new AppError('CONFLICT', '相同请求仍在处理中'); // 并发重复提交，提示稍后重试
    }
    const storedBody = JSON.parse(String(existing.response_body)); // 回放首次成功响应
    return {
      replay: { status: Number(existing.response_status), body: storedBody },
      save: noop,
      abandon: noop,
    };
  }

  // 先落占位行：response_status / response_body 留空表示尚未完成
  await exec(
    db,
    `INSERT INTO idempotency_keys (key, user_id, method, path, request_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [key, userId, method, path, requestHash, now()],
  );

  return {
    replay: null,
    save: async (status: number, respBody: unknown) => {
      // 仅成功响应可回放；落库失败静默忽略，不影响业务响应
      if (status >= 400) return;
      await exec(
        db,
        `UPDATE idempotency_keys SET response_status = ?, response_body = ? WHERE key = ? AND user_id = ?`,
        [status, JSON.stringify(respBody), key, userId],
      );
    },
    abandon: async () => {
      await exec(db, 'DELETE FROM idempotency_keys WHERE key = ? AND user_id = ?', [key, userId]); // 失败让位
    },
  };
}

export const commerceRouter = new Hono<AppEnv>();

// ===== 一、购物车 =====

/** 购物车行对外视图：小计 = 快照单价 × 数量（整数分） */
function cartItemView(row: Row) {
  const quantity = Number(row.quantity); // 数量
  const unitPrice = Number(row.unit_price_cents); // 快照单价（分）
  return {
    id: row.id,
    product_id: row.product_id,
    product_code: row.product_code,
    title: row.title,
    quantity,
    selected: Number(row.selected) === 1,
    unit_price_cents: unitPrice,
    subtotal_cents: unitPrice * quantity, // 行小计（分）
  };
}

/** 读取本人购物车并汇总选中小计 / 总价 */
async function readCart(db: Db, userId: string) {
  const rows = await many<Row>(db, 'SELECT * FROM cart_items WHERE user_id = ? ORDER BY created_at ASC', [userId]); // 本人行
  const items = rows.map(cartItemView); // 视图投影
  const selected = items.filter((i) => i.selected); // 选中行
  const selectedSubtotal = selected.reduce((sum, i) => sum + i.subtotal_cents, 0); // 选中小计（分）
  const total = items.reduce((sum, i) => sum + i.subtotal_cents, 0); // 购物车总价（分）
  return { items, selected_count: selected.length, selected_subtotal_cents: selectedSubtotal, total_cents: total };
}

/** GET /cart：我的购物车（登录；空车返回空数组与零金额，不建行） */
commerceRouter.get('/cart', async (c) => {
  const user = requireUser(c); // 登录态
  await ensureCartTable(c.env.MIM_DB); // 懒建表
  const cart = await readCart(c.env.MIM_DB, user.id); // 读车 + 汇总
  return c.json(cart);
});

/** POST /cart/items：加购；同商品累加数量，价格以服务端商品快照为准 */
commerceRouter.post('/cart/items', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const code = String(body.product_code ?? '').trim(); // 商品编码
  const quantity = Math.min(10, Math.max(1, Number(body.quantity ?? 1) || 1)); // 数量钳到 1–10
  if (!code) throw new AppError('VALIDATION_FAILED', '缺少 product_code'); // 400

  const product = await one<Row>(
    c.env.MIM_DB,
    "SELECT id, code, name, price_cents, status FROM shop_products WHERE code = ? AND status = 'active'",
    [code],
  ); // 只取在售商品
  if (!product) throw new AppError('NOT_FOUND', '商品不存在或已下架'); // 404 不泄露下架细节

  await ensureCartTable(c.env.MIM_DB); // 懒建表
  const existing = await one<Row>(
    c.env.MIM_DB,
    'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ?',
    [user.id, product.id],
  ); // 同商品已有行则累加
  if (existing) {
    const nextQty = Math.min(10, Number(existing.quantity) + quantity); // 累加后仍封顶 10
    await exec(
      c.env.MIM_DB,
      'UPDATE cart_items SET quantity = ?, unit_price_cents = ?, title = ?, updated_at = ? WHERE id = ?',
      [nextQty, Number(product.price_cents), String(product.name), now(), existing.id],
    ); // 单价刷新为当前服务端价格快照
    const row = await one<Row>(c.env.MIM_DB, 'SELECT * FROM cart_items WHERE id = ?', [existing.id]); // 回查
    return c.json({ item: cartItemView(row as Row), cart: await readCart(c.env.MIM_DB, user.id) });
  }

  const id = `cart-${uuidv7()}`; // 购物车行主键
  await exec(
    c.env.MIM_DB,
    `INSERT INTO cart_items (id, user_id, product_id, product_code, title, quantity, selected, unit_price_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [id, user.id, product.id, product.code, product.name, quantity, Number(product.price_cents), now(), now()],
  ); // 新行默认选中
  const row = await one<Row>(c.env.MIM_DB, 'SELECT * FROM cart_items WHERE id = ?', [id]); // 回查
  return c.json({ item: cartItemView(row as Row), cart: await readCart(c.env.MIM_DB, user.id) }, 201);
});

/** PATCH /cart/items/:id：改数量 / 选中状态；越权 404 */
commerceRouter.patch('/cart/items/:id', async (c) => {
  const user = requireUser(c); // 登录态
  const id = c.req.param('id'); // 行主键
  const body = await bodyOf(c); // 请求体
  const row = await one<Row>(c.env.MIM_DB, 'SELECT * FROM cart_items WHERE id = ? AND user_id = ?', [id, user.id]); // 归属校验
  if (!row) throw new AppError('NOT_FOUND', '购物车行不存在'); // 越权 / 不存在统一 404

  const sets: string[] = []; // 动态 SET 片段
  const values: unknown[] = []; // 绑定参数
  if (body.quantity !== undefined) {
    const qty = Math.min(10, Math.max(1, Number(body.quantity) || 1)); // 数量钳到 1–10
    sets.push('quantity = ?');
    values.push(qty);
  }
  if (body.selected !== undefined) {
    sets.push('selected = ?'); // 选中位 0/1
    values.push(body.selected ? 1 : 0);
  }
  if (sets.length === 0) throw new AppError('VALIDATION_FAILED', '没有可更新的字段'); // 400
  sets.push('updated_at = ?');
  values.push(now(), id);
  await exec(c.env.MIM_DB, `UPDATE cart_items SET ${sets.join(', ')} WHERE id = ?`, values); // 局部更新
  const updated = await one<Row>(c.env.MIM_DB, 'SELECT * FROM cart_items WHERE id = ?', [id]); // 回查
  return c.json({ item: cartItemView(updated as Row), cart: await readCart(c.env.MIM_DB, user.id) });
});

/** DELETE /cart/items/:id：删除购物车行；越权 404 */
commerceRouter.delete('/cart/items/:id', async (c) => {
  const user = requireUser(c); // 登录态
  const id = c.req.param('id'); // 行主键
  const row = await one<Row>(c.env.MIM_DB, 'SELECT id FROM cart_items WHERE id = ? AND user_id = ?', [id, user.id]); // 归属校验
  if (!row) throw new AppError('NOT_FOUND', '购物车行不存在'); // 越权 / 不存在统一 404
  await exec(c.env.MIM_DB, 'DELETE FROM cart_items WHERE id = ?', [id]); // 删除
  return c.json({ ok: true, cart: await readCart(c.env.MIM_DB, user.id) });
});

// ===== 二、订单 =====

/** 下单行入参：商品编码 + 数量；单价由服务端重算 */
interface OrderLineInput {
  product_code: string;
  quantity: number;
}

/** 解析下单入参：直购 items 或购物车选中行；返回服务端核验后的商品行 */
async function resolveOrderLines(
  db: Db,
  userId: string,
  body: Record<string, unknown>,
): Promise<Array<{ product: Row; quantity: number; unitPrice: number; title: string }>> {
  const rawItems = Array.isArray(body.items) ? (body.items as unknown[]) : []; // 直购清单
  const lines: OrderLineInput[] = rawItems.map((raw) => {
    const item = (raw ?? {}) as Record<string, unknown>; // 单行入参
    return { product_code: String(item.product_code ?? '').trim(), quantity: Number(item.quantity ?? 1) };
  });

  let cartRowIds: string[] = []; // 购物车路径下被消费的行 ID（用于下单后清车）
  if (lines.length === 0) {
    // 未直购：取购物车选中行
    const cartRows = await many<Row>(
      db,
      'SELECT ci.*, sp.price_cents, sp.name AS product_name FROM cart_items ci JOIN shop_products sp ON sp.id = ci.product_id WHERE ci.user_id = ? AND ci.selected = 1',
      [userId],
    );
    cartRowIds = cartRows.map((r) => String(r.id));
    for (const cartRow of cartRows) {
      lines.push({ product_code: String(cartRow.product_code), quantity: Number(cartRow.quantity) });
    }
  }

  if (lines.length === 0) throw new AppError('VALIDATION_FAILED', '购物车为空，无法下单'); // 400

  const resolved: Array<{ product: Row; quantity: number; unitPrice: number; title: string }> = [];
  for (const line of lines) {
    const quantity = Math.min(10, Math.max(1, Math.trunc(line.quantity) || 1)); // 数量钳到 1–10
    const product = await one<Row>(
      db,
      "SELECT id, code, name, price_cents, status FROM shop_products WHERE code = ? AND status = 'active'",
      [line.product_code],
    ); // 服务端按编码取在售商品
    if (!product) throw new AppError('NOT_FOUND', `商品 ${line.product_code} 不存在或已下架`); // 404
    resolved.push({
      product,
      quantity,
      unitPrice: Number(product.price_cents), // 单价只认库内价格
      title: String(product.name),
    });
  }
  // 把购物车待清行挂到会话级结果：通过闭包外的返回结构带出
  (resolved as unknown as { cartRowIds?: string[] }).cartRowIds = cartRowIds;
  return resolved;
}

/** 订单明细对外视图 */
function orderItemView(row: Row) {
  const quantity = Number(row.quantity); // 数量
  const unitPrice = Number(row.unit_price_cents); // 快照单价（分）
  return {
    id: row.id,
    product_id: row.product_id,
    title: row.title,
    quantity,
    unit_price_cents: unitPrice,
    subtotal_cents: unitPrice * quantity, // 行小计（分）
  };
}

/** POST /commerce/orders：从购物车或直购生成订单；金额服务端重算，写订单 + 明细，清车 */
commerceRouter.post('/commerce/orders', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const idem = await openIdempotency(c, user.id, body); // 幂等会话
  if (idem.replay) return c.json(idem.replay.body, idem.replay.status as 201); // 回放首次结果

  try {
    const lines = await resolveOrderLines(c.env.MIM_DB, user.id, body); // 核验商品 + 数量
    const cartRowIds = (lines as unknown as { cartRowIds?: string[] }).cartRowIds ?? []; // 购物车待清行
    const totalCents = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0); // 原价合计（分）
    const payableCents = totalCents; // 本阶段无优惠：实付 = 原价（分）
    if (payableCents <= 0) throw new AppError('VALIDATION_FAILED', '该对象无需支付'); // 0 元不走订单链路

    const orderId = `ord-${uuidv7()}`; // 订单主键
    const nowIso = now(); // 下单时间戳
    const orderStatements = [
      stmt(
        c.env.MIM_DB,
        `INSERT INTO orders (id, user_id, source, source_id, status, channel, currency, total_cents, discount_cents, payable_cents, created_at)
         VALUES (?, ?, 'shop', ?, 'pending', 'manual', 'CNY', ?, 0, ?, ?)`,
        [orderId, user.id, orderId, totalCents, payableCents, nowIso],
      ), // 统一订单行：source_id 自指，保证 UNIQUE(source, source_id) 唯一
    ];
    for (const line of lines) {
      orderStatements.push(
        stmt(
          c.env.MIM_DB,
          `INSERT INTO order_items (id, order_id, product_id, title, quantity, unit_price_cents, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, '{}')`,
          [`oi-${uuidv7()}`, orderId, line.product.id, line.title, line.quantity, line.unitPrice],
        ), // 明细行：名称 / 单价下单快照
      );
    }
    for (const cartRowId of cartRowIds) {
      orderStatements.push(stmt(c.env.MIM_DB, 'DELETE FROM cart_items WHERE id = ? AND user_id = ?', [cartRowId, user.id])); // 消费选中行
    }
    await batch(c.env.MIM_DB, orderStatements); // 同事务落库：订单 + 明细 + 清车

    const items = await many<Row>(c.env.MIM_DB, 'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC', [orderId]); // 明细回读
    const order = {
      id: orderId,
      status: 'pending',
      source: 'shop',
      channel: 'manual',
      currency: 'CNY',
      total_cents: totalCents,
      discount_cents: 0,
      payable_cents: payableCents,
      items: items.map(orderItemView),
      created_at: nowIso,
    };
    await idem.save(201, { order }); // 成功响应落幂等表
    return c.json({ order }, 201);
  } catch (err) {
    await idem.abandon(); // 失败让位：允许修正后同键重试
    throw err;
  }
});

/** GET /commerce/orders：我的订单分页（倒序） */
commerceRouter.get('/commerce/orders', async (c) => {
  const user = requireUser(c); // 登录态
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50)); // 每页上限 200
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0); // 偏移 0 起算
  const totalRow = await one<Row>(c.env.MIM_DB, 'SELECT COUNT(*) AS n FROM orders WHERE user_id = ?', [user.id]); // 本人总数
  const items = await many<Row>(
    c.env.MIM_DB,
    'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
    [user.id, limit, offset],
  ); // 当前页
  return c.json({ items: items.map((o) => ({ ...o, items: [] })), total: Number(totalRow?.n ?? 0), offset, limit });
});

/** GET /commerce/orders/:id：订单详情 + 明细；仅本人可读，越权 404 */
commerceRouter.get('/commerce/orders/:id', async (c) => {
  const user = requireUser(c); // 登录态
  const id = c.req.param('id'); // 订单主键
  const order = await one<Row>(c.env.MIM_DB, 'SELECT * FROM orders WHERE id = ? AND user_id = ?', [id, user.id]); // 归属校验
  if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 越权 / 不存在统一 404
  const items = await many<Row>(c.env.MIM_DB, 'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC', [id]); // 明细
  return c.json({ order: { ...order, items: items.map(orderItemView) } });
});

/** POST /commerce/orders/:id/cancel：仅 pending 可取消；其余状态 409 */
commerceRouter.post('/commerce/orders/:id/cancel', async (c) => {
  const user = requireUser(c); // 登录态
  const id = c.req.param('id'); // 订单主键
  const order = await one<Row>(c.env.MIM_DB, 'SELECT id, status FROM orders WHERE id = ? AND user_id = ?', [id, user.id]); // 归属校验
  if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 越权 / 不存在统一 404
  if (order.status !== 'pending') {
    throw new AppError('CONFLICT', `当前订单状态 ${String(order.status)} 不可取消`); // 409 状态机冲突
  }
  await exec(c.env.MIM_DB, "UPDATE orders SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'pending'", [id, user.id]); // 条件抢占更新
  return c.json({ ok: true, status: 'cancelled' });
});

// ===== 三、钱包 =====

/** 读取钱包快照：无钱包行返回零值且不建行；冻结额仅统计 pending 提现 */
async function readWalletSnapshot(db: Db, userId: string) {
  const wallet = await one<Row>(db, 'SELECT balance_cents, withdrawable_cents, points FROM wallets WHERE user_id = ?', [userId]); // 钱包行
  const reservedRow = await one<Row>(
    db,
    "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM withdrawal_requests WHERE user_id = ? AND status = 'pending'",
    [userId],
  ); // 冻结额（处理中申请）
  const balance = Number(wallet?.balance_cents ?? 0); // 总余额（分），无行回落 0
  const withdrawable = Math.max(0, Math.min(Number(wallet?.withdrawable_cents ?? 0), balance)); // 可提现夹紧到 [0, balance]
  const reserved = Number(reservedRow?.total ?? 0); // 冻结额（分）
  const available = Math.max(0, withdrawable - reserved); // 可用额度（分）
  return { balance_cents: balance, withdrawable_cents: withdrawable, reserved_cents: reserved, available_cents: available, points: Number(wallet?.points ?? 0) };
}

/** GET /wallet：余额 / 冻结 / 可用 / 积分；无钱包行零值返回，不建行 */
commerceRouter.get('/wallet', async (c) => {
  const user = requireUser(c); // 登录态
  const snapshot = await readWalletSnapshot(c.env.MIM_DB, user.id); // 快照（不建行）
  const transactions = await many<Row>(
    c.env.MIM_DB,
    'SELECT id, kind, amount_cents, points, note, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30',
    [user.id],
  ); // 最近 30 条流水
  return c.json({ ...snapshot, transactions });
});

/** GET /wallet/transactions：钱包流水分页 */
commerceRouter.get('/wallet/transactions', async (c) => {
  const user = requireUser(c); // 登录态
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) || 50)); // 每页上限 100
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0); // 偏移 0 起算
  const items = await many<Row>(
    c.env.MIM_DB,
    'SELECT id, kind, amount_cents, points, ref_type, ref_id, note, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
    [user.id, limit, offset],
  ); // 当前页流水
  return c.json({ items, offset, limit });
});

/** GET /wallet/withdrawals：可提现快照 + 我的申请列表 */
commerceRouter.get('/wallet/withdrawals', async (c) => {
  const user = requireUser(c); // 登录态
  const snapshot = await readWalletSnapshot(c.env.MIM_DB, user.id); // 快照
  const items = await many<Row>(
    c.env.MIM_DB,
    'SELECT id, amount_cents, status, method, account_name, account_no, review_note, created_at, reviewed_at, paid_at FROM withdrawal_requests WHERE user_id = ? ORDER BY created_at DESC',
    [user.id],
  ); // 本人申请列表
  return c.json({ ...snapshot, min_withdraw_cents: MIN_WITHDRAW_CENTS, methods: [...WITHDRAW_METHODS], items });
});

/** POST /wallet/withdrawals：提交提现申请；余额不足 400 WALLET_INSUFFICIENT，落 pending */
commerceRouter.post('/wallet/withdrawals', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const idem = await openIdempotency(c, user.id, body); // 幂等会话
  if (idem.replay) return c.json(idem.replay.body, idem.replay.status as 201); // 回放首次结果

  try {
    const amountCents = assertPositiveInt(body.amount_cents, '提现金额'); // 正整数分
    const method = String(body.method ?? ''); // 收款方式
    if (!(WITHDRAW_METHODS as readonly string[]).includes(method)) {
      throw new AppError('VALIDATION_FAILED', '收款方式非法', { allowed: [...WITHDRAW_METHODS] }); // 400
    }
    const accountName = String(body.account_name ?? '').trim(); // 收款人姓名
    const accountNo = String(body.account_no ?? '').trim(); // 收款账号
    if (accountName.length < 2 || accountName.length > 40) {
      throw new AppError('VALIDATION_FAILED', '收款人姓名需 2–40 个字符', { field: 'account_name' }); // 400
    }
    if (accountNo.length < 4 || accountNo.length > 64) {
      throw new AppError('VALIDATION_FAILED', '收款账号需 4–64 个字符', { field: 'account_no' }); // 400
    }
    if (amountCents < MIN_WITHDRAW_CENTS) {
      throw new AppError('VALIDATION_FAILED', `单笔提现不得低于 ${(MIN_WITHDRAW_CENTS / 100).toFixed(2)} 元`, { reason: 'BELOW_MINIMUM', min_withdraw_cents: MIN_WITHDRAW_CENTS }); // 400 门槛
    }

    const snapshot = await readWalletSnapshot(c.env.MIM_DB, user.id); // 复核可用额度
    if (snapshot.available_cents < amountCents) {
      throw new AppError('VALIDATION_FAILED', '可提现余额不足', {
        reason: 'WALLET_INSUFFICIENT', // 前端据此提示余额不足（封闭错误码清单内挂在 details.reason）
        available_cents: snapshot.available_cents,
        withdrawable_cents: snapshot.withdrawable_cents,
        balance_cents: snapshot.balance_cents,
      }); // 400 WALLET_INSUFFICIENT
    }

    const id = `wd-${uuidv7()}`; // 申请主键
    const nowIso = now(); // 申请时间戳
    await exec(
      c.env.MIM_DB,
      `INSERT INTO withdrawal_requests
         (id, user_id, amount_cents, status, method, account_name, account_no, review_note, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, '', ?, ?)`,
      [id, user.id, amountCents, method, accountName, accountNo, nowIso, nowIso],
    ); // 落 pending 申请：额度冻结由后续审核 / 冻结链路处理
    const request = await one<Row>(c.env.MIM_DB, 'SELECT * FROM withdrawal_requests WHERE id = ?', [id]); // 回读
    await idem.save(201, { request }); // 成功响应落幂等表
    return c.json({ request }, 201);
  } catch (err) {
    await idem.abandon(); // 失败让位
    throw err;
  }
});

// ===== 四、支付意图 =====

/** GET /payments/channels：渠道配置状态（未配置 enabled:false + reason，不回传密钥） */
commerceRouter.get('/payments/channels', (c) => {
  const channels = channelMetas(c.env); // 渠道矩阵
  return c.json({ channels });
});

/** POST /payments/intents：按订单创建支付意图；渠道未接入 status:'unavailable'，不伪造 pay_url */
commerceRouter.post('/payments/intents', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const purpose = String(body.purpose ?? ''); // 支付目的
  const refId = String(body.ref_id ?? '').trim(); // 业务单号（订单 ID）
  const provider = String(body.provider ?? ''); // 渠道标识

  if (purpose !== 'shop_order') {
    throw new AppError('VALIDATION_FAILED', '本阶段仅支持商城订单支付', { purpose }); // 400 目的限定
  }
  if (!(PAY_PROVIDERS as readonly string[]).includes(provider)) {
    throw new AppError('VALIDATION_FAILED', '不支持的支付渠道', { provider }); // 400 渠道白名单
  }
  if (!refId) throw new AppError('VALIDATION_FAILED', '缺少 ref_id'); // 400

  const order = await one<Row>(
    c.env.MIM_DB,
    'SELECT id, user_id, status, payable_cents FROM orders WHERE id = ? AND user_id = ?',
    [refId, user.id],
  ); // 订单归属校验
  if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 越权 / 不存在统一 404
  if (order.status !== 'pending') throw new AppError('CONFLICT', '当前订单无需在线支付'); // 409 非待支付
  const amountCents = Number(order.payable_cents); // 金额取订单实付，不接受客户端传入
  if (amountCents <= 0) throw new AppError('VALIDATION_FAILED', '该对象无需支付'); // 0 元不走支付

  const meta = channelById(channelMetas(c.env), provider); // 渠道元数据
  if (!meta || !meta.enabled) {
    // 渠道未接入：不落意图行、不伪造 pay_url / qr_text，明确标注不可用原因
    return c.json({ status: 'unavailable', provider, reason: meta?.note ?? '渠道未配置', intent: null });
  }

  const intentId = `pi-${uuidv7()}`; // 支付意图主键
  const nowIso = now(); // 创建时间戳
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 分钟过期
  await exec(
    c.env.MIM_DB,
    `INSERT INTO payment_intents (id, user_id, purpose, ref_id, provider, amount_cents, status, pay_url, qr_text, expires_at, created_at)
     VALUES (?, ?, 'shop_order', ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
    [intentId, user.id, refId, provider, amountCents, expiresAt, nowIso],
  ); // 落 pending 意图；pay_url / qr_text 留空，待渠道适配器接入后回填
  const intent = await one<Row>(c.env.MIM_DB, 'SELECT * FROM payment_intents WHERE id = ?', [intentId]); // 回读
  const next = provider === 'manual' ? 'offline_confirm' : 'order'; // 人工线走线下确认，其余渠道走下单回跳
  return c.json({ intent, next, pay_url: null }, 201);
});

/** GET /payments/intents/:id：支付意图详情；仅本人可读，越权 404 */
commerceRouter.get('/payments/intents/:id', async (c) => {
  const user = requireUser(c); // 登录态
  const id = c.req.param('id'); // 意图主键
  const intent = await one<Row>(c.env.MIM_DB, 'SELECT * FROM payment_intents WHERE id = ? AND user_id = ?', [id, user.id]); // 归属校验
  if (!intent) throw new AppError('NOT_FOUND', '支付单不存在'); // 越权 / 不存在统一 404
  return c.json({ intent, refunds: [] }); // 扩展渠道退款记录待后续阶段接入，本阶段空数组
});
