/**
 * 统一交易域（2026-11-14 P0-A 第 1 步）：启动期把并行订单回填成一套，并提供统一只读查询。
 *
 * 现状（诊断文档 §1.1）：
 *   - 实物 / 卡密：shop_products + shop_orders + shipments
 *   - 付费资产：paid_assets + asset_purchases
 *   - 社区付费阅读：community_threads.price_cents + community_purchases（2026-11-15 起直写本域）
 * 多套订单表导致「我的订单 / 退款 / 对账 / GMV」都要写多段并手工合并。
 *
 * 本文件边界（有意做小）：
 *   1. 回填幂等（UNIQUE(source, source_id) 保证重复启动不加行），并提供只读查询；
 *   2. 旧表与旧接口原样服务，不做读切换；社区付费阅读是本域第一条直写产线（扣费 / 解锁 / 落单同一事务），
 *      其余两条仍待逐条搬写路径；
 *   3. 任何时刻删掉 50-unified-commerce.sql 建的五张表即可回到旧路径，回滚成本为零。
 */

import type { Db } from '../types.js'; // 数据库类型（better-sqlite3 同步句柄）

/** 统一订单来源产线：迁移期用于区分历史来源与后续写路径 */
export type UnifiedOrderSource = 'shop' | 'asset' | 'community';

/** 统一订单明细行 */
export interface UnifiedOrderItem {
  id: string; // 明细主键
  product_id: string; // 商品主键（回填时等于源商品主键）
  product_code: string | null; // 商品业务编码（取自统一 products.code），前端寻址与回退展示用
  title: string; // 下单时商品名快照
  quantity: number; // 数量
  unit_price_cents: number; // 下单时单价（分）
}

/** 统一订单视图：对外 /api/v1/commerce/orders 直接返回该结构 */
export interface UnifiedOrder {
  id: string; // 统一订单主键
  user_id: string; // 下单用户
  source: UnifiedOrderSource; // 来源产线
  source_id: string; // 源订单主键，便于回查旧表；旧履约 / 写路径仍按它定位源订单
  status: string; // 统一状态机取值
  channel: string; // 结算通道
  currency: string; // 结算币种
  total_cents: number; // 原价合计
  discount_cents: number; // 优惠合计
  payable_cents: number; // 实付金额
  created_at: string; // 下单时间
  paid_at: string | null; // 支付完成时间
  product_code: string | null; // 首件商品编码，与明细同源，供模块 / 商品列表回退展示
  delivery_kind: string | null; // 实物线发货方式（旧 shop_orders.delivery_kind），仅 shop 来源有值，其余为 null
  delivered_content: string | null; // 卡密 / 人工说明（旧 shop_orders.delivered_content），仅 shop 来源有值，其余为 null
  shipping: { carrier: string; tracking_no: string; status: string; updated_at: string } | null; // 物流单（shipments 实时派生），未发货为 null
  after_sales_status: string | null; // 最近一条售后申请状态，无申请为 null
  items: UnifiedOrderItem[]; // 订单明细
}

/** 统一订单列表查询选项：source 缺省返回四源全部，指定后只回该产线（迁移期保留各页面原口径） */
export interface UnifiedOrderQuery {
  source?: UnifiedOrderSource; // 来源产线过滤
  limit?: number; // 分页大小，缺省由路由层解析
  offset?: number; // 分页偏移，缺省从第 0 条起
}

/** 回填结果计数：启动日志与测试断言共用 */
export interface BackfillResult {
  products: number; // 新写入的商品行数
  orders: number; // 新写入的订单行数
  items: number; // 新写入的明细行数
}

/** 从多语言 JSON 列取展示名：解析失败或取不到 zh-CN 时回落到业务编码，绝不抛错中断回填 */
function titleOf(json: string | null | undefined, fallback: string): string {
  if (!json) return fallback; // 空列直接回落
  try { // 进入尝试块，异常在下方统一捕获
    const parsed = JSON.parse(json) as Record<string, string>; // 多语言对象形如 { "zh-CN": "...", "en-US": "..." }
    return parsed['zh-CN'] || parsed['en-US'] || fallback; // 优先中文，其次英文，最后编码
  } catch { // 捕获异常并转成本地化提示
    return fallback; // 历史脏数据不阻断回填
  }
}

/** 源表行在回填中用到的最小字段集（三张源表各自 SELECT 出来后映射到该形状） */
interface SourceOrderRow {
  id: string; // 源订单主键
  user_id: string; // 用户
  product_id: string; // 源商品主键
  product_code: string | null; // 源商品编码
  product_title: string; // 源商品名
  amount_cents: number; // 原价
  discount_cents: number; // 优惠
  payable_cents: number; // 实付
  status: string; // 源状态
  channel: string; // 渠道
  currency: string; // 币种
  created_at: string; // 下单时间
  paid_at: string | null; // 支付时间
}

/** 三条产线的状态归一：资产线没有状态列，直接视为已支付 */
function normalizeStatus(raw: string): string {
  if (['pending', 'paid', 'delivered', 'refunded', 'cancelled'].includes(raw)) return raw; // 已在统一集合内
  return 'paid'; // 其余（含资产线空状态）一律按已支付，避免出现无法归类的新状态
}

/**
 * 启动期回填：把四套历史订单写进统一五表。
 * 幂等依据是 orders 的 UNIQUE(source, source_id)，以及 products / order_items 的固定主键；
 * 因此每次进程启动都跑一遍也只会写入缺失行，不会重复也不会覆盖用户后续修改。
 */
export function backfillUnifiedCommerce(db: Db, now: string = new Date().toISOString()): BackfillResult {
  const result: BackfillResult = { products: 0, orders: 0, items: 0 }; // 计数器
  const insertProduct = db.prepare(
    `INSERT OR IGNORE INTO products (id, kind, code, title, price_cents, currency, stock, status, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
  ); // 商品行插入：kind 由调用方决定，meta_json 携带产线私有信息
  const insertOrder = db.prepare(
    `INSERT OR IGNORE INTO orders (id, user_id, source, source_id, status, channel, currency, total_cents, discount_cents, payable_cents, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ); // 订单行插入：唯一键 (source, source_id) 保证幂等
  const insertItem = db.prepare(
    `INSERT OR IGNORE INTO order_items (id, order_id, product_id, title, quantity, unit_price_cents, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ); // 明细行插入：主键固定为 uoi_<source>_<源主键>，重复启动不会加行

  // ---- 产线一：实物 / 卡密（shop_orders 联 shop_products 取名与类型） ----
  const shopRows = db
    .prepare(
      `SELECT o.id AS id, o.user_id AS user_id, o.product_id AS product_id, p.code AS product_code,
              p.name AS product_name, o.amount_cents AS amount_cents, o.discount_cents AS discount_cents,
              o.payable_cents AS payable_cents, o.status AS status, 'wallet' AS channel,
              'CNY' AS currency, o.created_at AS created_at, o.paid_at AS paid_at
         FROM shop_orders o LEFT JOIN shop_products p ON p.id = o.product_id`,
    )
    .all() as Array<SourceOrderRow & { product_name: string | null }>; // 实物线：余额结算，币种固定 CNY
  for (const row of shopRows) { // 逐行回填
    const source: UnifiedOrderSource = 'shop'; // 标记来源产线
    const status = normalizeStatus(row.status); // 状态归一
    const productTitle = row.product_name ?? row.product_code ?? row.product_id; // 商品名直接取快照
    const kind = 'physical'; // 实物线与卡密线在统一商品表里都归 physical，具体交付由 fulfillment 表达
    const productRun = insertProduct.run(row.product_id, kind, row.product_code, productTitle, row.amount_cents, 'CNY', '{}', row.created_at); // 商品行
    result.products += productRun.changes; // 统计新写入
    const orderRun = insertOrder.run(`uo_${source}_${row.id}`, row.user_id, source, row.id, status, 'wallet', 'CNY', row.amount_cents, row.discount_cents, row.payable_cents, row.created_at, row.paid_at); // 订单行
    result.orders += orderRun.changes; // 统计新写入
    const itemRun = insertItem.run(`uoi_${source}_${row.id}`, `uo_${source}_${row.id}`, row.product_id, productTitle, 1, row.amount_cents - row.discount_cents, '{"delivery":"shipment"}'); // 明细行（单价取优惠后）
    result.items += itemRun.changes; // 统计新写入
  }

  // ---- 产线三：付费资产（asset_purchases 联 paid_assets，无状态列视为已支付） ----
  const assetRows = db
    .prepare(
      `SELECT o.id AS id, o.user_id AS user_id, o.asset_id AS product_id, a.code AS product_code,
              a.title AS product_name, o.amount_cents AS amount_cents, 0 AS discount_cents,
              o.amount_cents AS payable_cents, 'paid' AS status, 'wallet' AS channel,
              'CNY' AS currency, o.created_at AS created_at, o.created_at AS paid_at
         FROM asset_purchases o LEFT JOIN paid_assets a ON a.id = o.asset_id`,
    )
    .all() as Array<SourceOrderRow & { product_name: string | null }>; // 资产线：一次性买断，无折扣无状态机
  for (const row of assetRows) { // 逐行回填
    const source: UnifiedOrderSource = 'asset'; // 标记来源产线
    const productTitle = row.product_name ?? row.product_code ?? row.product_id; // 资产标题
    const productRun = insertProduct.run(row.product_id, 'asset', row.product_code, productTitle, row.amount_cents, 'CNY', '{}', row.created_at); // 商品行
    result.products += productRun.changes; // 统计新写入
    const orderRun = insertOrder.run(`uo_${source}_${row.id}`, row.user_id, source, row.id, 'paid', 'wallet', 'CNY', row.amount_cents, 0, row.amount_cents, row.created_at, row.created_at); // 订单行
    result.orders += orderRun.changes; // 统计新写入
    const itemRun = insertItem.run(`uoi_${source}_${row.id}`, `uo_${source}_${row.id}`, row.product_id, productTitle, 1, row.amount_cents, '{"delivery":"content"}'); // 明细行
    result.items += itemRun.changes; // 统计新写入
  }

  // ---- 产线四：社区付费阅读（community_purchases 联 community_threads，余额一次买断） ----
  const communityRows = db
    .prepare(
      `SELECT p.id AS purchase_id, p.user_id AS user_id, p.thread_id AS thread_id, p.amount_cents AS price_cents,
              p.created_at AS created_at, t.title AS thread_title, t.board_id AS board_id
         FROM community_purchases p JOIN community_threads t ON t.id = p.thread_id
        WHERE p.amount_cents > 0`, // 0 元记录来自 VIP / 作者放行，不是交易
    )
    .all() as Array<CommunityPurchaseInput>;
  for (const row of communityRows) { // 与写路径共用同一落单函数，避免两套字段口径
    const written = recordCommunityPurchase(db, row);
    result.products += written.products;
    result.orders += written.orders;
    result.items += written.items;
  }

  void now; // 回填不依赖当前时间（各行用源表自己的 created_at），保留参数只为将来按时间窗迁移
  return result; // 返回计数，调用方打印日志
}

/** 社区付费阅读落单入参：由解锁端点或启动回填提供，一次写入即一条完整交易 */
export interface CommunityPurchaseInput {
  purchase_id: string; // community_purchases 主键，派生统一订单 / 支付 / 履约主键
  user_id: string; // 购买人
  thread_id: string; // 帖子主键（同时作为统一商品主键）
  thread_title: string; // 帖子标题快照
  board_id: string; // 所属板块，写入商品 meta 便于按板块对账
  price_cents: number; // 实付金额（分）
  created_at: string; // 成交时间
}

/** 统一交易域写入计数：解锁端点忽略，启动回填累加 */
export interface CommunityPurchaseWrite {
  order_id: string; // 统一订单主键
  products: number; // 新写入商品行数
  orders: number; // 新写入订单行数
  items: number; // 新写入明细行数
}

/**
 * 社区付费帖购买落单：商品 / 订单 / 明细 / 支付 / 履约一次写齐。
 * 调用方必须与钱包扣款、community_purchases 写入处在同一事务内，保证「扣费 / 解锁 / 落单」原子。
 * 全部 INSERT OR IGNORE 且主键由 purchase_id 派生，重复调用不会加行。
 */
export function recordCommunityPurchase(db: Db, input: CommunityPurchaseInput): CommunityPurchaseWrite {
  const orderId = `uo_community_${input.purchase_id}`; // 订单主键按源记录派生，天然幂等
  const productRun = db.prepare(
    `INSERT OR IGNORE INTO products (id, kind, code, title, price_cents, currency, stock, status, meta_json, created_at)
     VALUES (?, 'asset', ?, ?, ?, 'CNY', 0, 'active', ?, ?)`,
  ).run(input.thread_id, input.thread_id, input.thread_title, input.price_cents,
    JSON.stringify({ thread_id: input.thread_id, board_id: input.board_id }), input.created_at); // 付费帖按内容资产归类
  const orderRun = db.prepare(
    `INSERT OR IGNORE INTO orders (id, user_id, source, source_id, status, channel, currency, total_cents, discount_cents, payable_cents, created_at, paid_at)
     VALUES (?, ?, 'community', ?, 'paid', 'wallet', 'CNY', ?, 0, ?, ?, ?)`,
  ).run(orderId, input.user_id, input.purchase_id, input.price_cents, input.price_cents, input.created_at, input.created_at); // 余额一次结清，无折扣
  const itemRun = db.prepare(
    `INSERT OR IGNORE INTO order_items (id, order_id, product_id, title, quantity, unit_price_cents, meta_json)
     VALUES (?, ?, ?, ?, 1, ?, '{"delivery":"content"}')`,
  ).run(`uoi_community_${input.purchase_id}`, orderId, input.thread_id, input.thread_title, input.price_cents);
  db.prepare(
    `INSERT OR IGNORE INTO payments (id, order_id, provider, status, amount_cents, refunded_cents, created_at)
     VALUES (?, ?, 'wallet', 'paid', ?, 0, ?)`,
  ).run(`pay_community_${input.purchase_id}`, orderId, input.price_cents, input.created_at); // 支付流水与余额扣减一一对应
  db.prepare(
    `INSERT OR IGNORE INTO fulfillments (id, order_id, kind, payload_json, created_at)
     VALUES (?, ?, 'entitlement', ?, ?)`,
  ).run(`ful_community_${input.purchase_id}`, orderId,
    JSON.stringify({ thread_id: input.thread_id, purchase_id: input.purchase_id }), input.created_at); // 履约即阅读权
  return { order_id: orderId, products: productRun.changes, orders: orderRun.changes, items: itemRun.changes }; // 组装返回对象
}

/** 订单主体原始行：不含明细与派生展示字段，组装视图前的最小字段集 */
type RawOrderRow = Pick<UnifiedOrder, 'id' | 'user_id' | 'source' | 'source_id' | 'status' | 'channel' | 'currency' | 'total_cents' | 'discount_cents' | 'payable_cents' | 'created_at' | 'paid_at'>;

/** 实物线履约展示字段：迁移期只读回源 shop_orders 取发货方式与卡密说明；旧表冻结只读后该回源可移除 */
function shopFulfillment(db: Db, sourceId: string): {
  delivery_kind: string | null;
  delivered_content: string | null;
  shipping: { carrier: string; tracking_no: string; status: string; updated_at: string } | null;
  after_sales_status: string | null;
} {
  const row = db
    .prepare('SELECT delivery_kind, delivered_content FROM shop_orders WHERE id = ?') // 只读查询，不改动旧表
    .get(sourceId) as { delivery_kind: string | null; delivered_content: string | null } | undefined; // 命中行或空
  // 物流单：order_id 唯一，未建单即未发货
  const shipment = db
    .prepare('SELECT carrier, tracking_no, status, updated_at FROM shipments WHERE order_id = ?')
    .get(sourceId) as { carrier: string; tracking_no: string; status: string; updated_at: string } | undefined;
  // 售后：取最近一条申请，用于前端展示「售后处理中 / 已同意 / 已驳回」
  const afterSales = db
    .prepare('SELECT status FROM after_sales_requests WHERE order_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sourceId) as { status: string } | undefined;
  return { // 组装返回对象
    delivery_kind: row?.delivery_kind ?? null,
    delivered_content: row?.delivered_content ?? null,
    shipping: shipment ?? null,
    after_sales_status: afterSales?.status ?? null,
  }; // 回源落空时展示字段均为 null
}

/** 组装一条统一订单视图：挂明细、首件商品编码与实物线履约展示字段 */
function assembleOrder(db: Db, row: RawOrderRow): UnifiedOrder {
  const items = db
    .prepare(
      `SELECT i.id, i.product_id, p.code AS product_code, i.title, i.quantity, i.unit_price_cents
         FROM order_items i LEFT JOIN products p ON p.id = i.product_id
        WHERE i.order_id = ? ORDER BY i.id`,
    ) // 联统一商品表带出业务编码，供前端寻址与回退展示
    .all(row.id) as UnifiedOrderItem[]; // 明细行
  const fulfillment = row.source === 'shop' ? shopFulfillment(db, row.source_id) : { delivery_kind: null, delivered_content: null, shipping: null, after_sales_status: null }; // 仅实物线回源取履约展示字段
  return { // 统一订单视图
    ...row, // 主体字段原样带出
    product_code: items[0]?.product_code ?? null, // 首件商品编码，缺省 null
    delivery_kind: fulfillment.delivery_kind, // 发货方式（shop 来源）
    delivered_content: fulfillment.delivered_content, // 卡密 / 人工说明（shop 来源）
    shipping: fulfillment.shipping, // 物流单（shop 来源）
    after_sales_status: fulfillment.after_sales_status, // 最近售后状态（shop 来源）
    items, // 明细列表
  };
}

/** 统一订单过滤条件装配：list / count 共用同一 WHERE，保证分页条数与总数口径一致。 */
function orderWhere(userId: string, query: UnifiedOrderQuery): { where: string; params: unknown[] } {
  const where: string[] = ['o.user_id = ?']; // 归属过滤为必填条件
  const params: unknown[] = [userId]; // 与 where 占位符顺序一致的绑定参数
  if (query.source) { where.push('o.source = ?'); params.push(query.source); } // 指定产线时追加过滤，保留各页面原口径
  return { where: where.join(' AND '), params }; // 返回装配结果
} // 代码块结束

/** 统一订单只读查询：按用户倒序取最近 N 条，并附带明细；source 缺省返回三源全部；offset 用于翻页。 */
export function listUnifiedOrders(db: Db, userId: string, query: UnifiedOrderQuery = {}): UnifiedOrder[] {
  const limit = query.limit ?? 50; // 分页大小缺省 50
  const offset = Math.max(query.offset ?? 0, 0); // 偏移非法值回落首页
  const { where, params } = orderWhere(userId, query); // 复用同一过滤装配
  const rows = db
    .prepare(
      `SELECT o.id, o.user_id, o.source, o.source_id, o.status, o.channel, o.currency, o.total_cents, o.discount_cents,
              o.payable_cents, o.created_at, o.paid_at
         FROM orders o WHERE ${where} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as RawOrderRow[]; // 先取订单主体
  return rows.map((row) => assembleOrder(db, row)); // 逐条组装视图
}

/** 统一订单总数：与列表同一归属 / 产线过滤下的真实 COUNT(*)，不再用 items.length 假计数。 */
export function countUnifiedOrders(db: Db, userId: string, query: UnifiedOrderQuery = {}): number {
  const { where, params } = orderWhere(userId, query); // 复用同一过滤装配
  const row = db.prepare(`SELECT COUNT(*) AS total FROM orders o WHERE ${where}`).get(...params) as { total: number }; // 注册 GET 路由 / 中间件处理器
  return row.total; // 返回当前函数的处理结果
}

/** 单笔统一订单：找不到或不属于当前用户时返回 null，路由据此回 404（不泄露他人订单是否存在） */
export function getUnifiedOrder(db: Db, orderId: string, userId: string): UnifiedOrder | null {
  const row = db
    .prepare(
      `SELECT o.id, o.user_id, o.source, o.source_id, o.status, o.channel, o.currency, o.total_cents, o.discount_cents,
              o.payable_cents, o.created_at, o.paid_at
         FROM orders o WHERE o.id = ? AND o.user_id = ?`,
    )
    .get(orderId, userId) as RawOrderRow | undefined; // 主体行
  if (!row) return null; // 不存在或越权
  return assembleOrder(db, row); // 合并明细与履约展示字段
}

/** 统一订单汇总：给「个人中心 / 商业化中台」提供一条口径，不再让前端自己合并三源 */
export function summarizeUnifiedOrders(db: Db, userId: string): { total: number; paid: number; pending: number; refunded: number; payable_cents: number } {
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n, SUM(payable_cents) AS amount FROM orders WHERE user_id = ? GROUP BY status`)
    .all(userId) as Array<{ status: string; n: number; amount: number }>; // 按状态分组
  const summary = { total: 0, paid: 0, pending: 0, refunded: 0, payable_cents: 0 }; // 初始化，保证空库也返回完整形状
  for (const row of rows) { // 累加各状态
    summary.total += row.n; // 订单总数
    if (row.status === 'paid' || row.status === 'delivered') summary.paid += row.n; // 已支付口径包含已发货
    else if (row.status === 'pending') summary.pending += row.n; // 待支付
    else if (row.status === 'refunded') summary.refunded += row.n; // 已退款
    summary.payable_cents += row.amount ?? 0; // 实付合计（退款仍计入总额，便于对账口径统一）
  }
  return summary; // 返回固定字段集
}
