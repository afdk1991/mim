/**
 * 独立商城后台写入面（RBAC 控制面）：商品 / 优惠码 / 充值卡密 / VIP 套餐四类数据的 CRUD。
 *
 * 鉴权口径：全部端点挂 `requirePermission('commerce:write')`；
 *   - 未带凭证 / 令牌无效 → 401 AUTH_UNAUTHORIZED（由中间件抛出）；
 *   - 已登录但缺权限点 → 403 FORBIDDEN；
 *   - 入参非法 → 400 VALIDATION_FAILED；
 *   - 唯一键冲突 / 仍被订单引用 → 409 CONFLICT；
 *   - 目标不存在 → 404 NOT_FOUND。
 *
 * 表结构口径：仅读写既有表（shop_products / coupons / wallet_cards / vip_plans /
 * shop_card_keys）；卡密作废留痕列 voided_at 走 schema.d 的 ALTER_ADD 补齐，不改既有建表语句。
 */

import { Router, type Request } from 'express'; // 路由工厂：产出可挂到 /api/v1 的 Router 实例；Request 类型供分页辅助签名
import { randomInt } from 'node:crypto'; // 卡密码段随机字符选取，避免可猜测
import { z } from 'zod'; // 声明式请求体校验，统一经 parse 转译为 VALIDATION_FAILED
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常 + 主键生成
import { clockOf } from '../domain.js'; // 统一时钟：测试可注入固定时间
import { requirePermission } from '../middleware.js'; // 细粒度权限门禁
import { createMallRouter } from './mall.js'; // 全量商城目录只读接口：公开 GET，与后台写端点同属商城命名空间
import { parse } from '../validate.js'; // zod 校验包装：失败抛 VALIDATION_FAILED 并透出 issues
import { jsonParse, pathParam } from '../utils.js'; // JSON 文本容错解析 + 路径参数类型收敛
import { auditActor, audited, writeAudit } from '../audit.js'; // 统一审计留痕：商品改价 / 套餐增删 / 卡密作废
import type { ApiDeps, Db } from '../types.js'; // 依赖容器与数据库连接类型，仅编译期引用

// ── 行结构与视图映射 ────────────────────────────────────────────────────────

/** 商品表行结构：列名与 schema.sql 严格一一对应 */
interface ProductRow {
  id: string; // 商品主键
  code: string; // 商品编码，唯一，下单按 code 定位
  name: string; // 商品名
  summary: string; // 简介
  kind: 'physical' | 'virtual_auto' | 'virtual_manual'; // 发货方式
  price_cents: number; // 售价（分）
  cover_url: string | null; // 封面图地址，可空
  stock: number; // 实物 / 人工发货库存；自动发卡密商品以卡密可用数为准
  delivery_note: string; // 发货说明
  status: 'active' | 'off'; // 上架位：active 在售，off 下架
  sort_order: number; // 展示排序权重
  created_at: string; // 创建时间
  available: number; // 可售数量（视图计算列：自动发货取未用卡密数）
  key_count: number; // 卡密库存总数（含已用），后台核对用
} // ProductRow 结束

/** 优惠码表行结构 */
interface CouponRow {
  id: string; // 优惠码主键
  code: string; // 优惠码，唯一，入库统一大写
  kind: 'fixed' | 'percent'; // fixed 固定立减 / percent 百分比折扣
  value: number; // fixed 为立减金额（分）；percent 为 1-100
  min_amount_cents: number; // 最低可用订单金额（分）
  max_uses: number; // 最大核销次数，0 表示不限
  used_count: number; // 已核销次数
  active: number; // 1 启用 / 0 停用
  starts_at: string | null; // 生效起始时间，null 表示立即生效
  expires_at: string | null; // 过期时间，null 表示长期有效
} // CouponRow 结束

/** 充值卡密表行结构 */
interface CardRow {
  id: string; // 卡密主键
  code: string; // 卡密码，唯一
  amount_cents: number; // 面额（分）
  status: 'unused' | 'used'; // 兑换状态
  used_by: string | null; // 兑换用户 ID
  used_at: string | null; // 兑换时间
  voided_at: string | null; // 作废时间，null 表示未作废
  created_at: string; // 生成时间
} // CardRow 结束

/** VIP 套餐表行结构 */
interface PlanRow {
  id: string; // 套餐主键
  code: string; // 套餐编码，唯一
  name: string; // 套餐名
  level: number; // 会员等级
  price_cents: number; // 售价（分）
  duration_days: number; // 有效期天数
  perks: string; // 权益清单 JSON 文本
  sort_order: number; // 展示排序权重
  active: number; // 1 启用 / 0 停用
} // PlanRow 结束

/** 商品对外视图：直接透传既有字段，available / key_count 供后台库存核对 */
function productView(row: ProductRow) {
  return { // 返回前端可直接渲染的对象
    id: row.id, // 商品主键
    code: row.code, // 编码
    name: row.name, // 名称
    summary: row.summary, // 简介
    kind: row.kind, // 发货方式
    price_cents: row.price_cents, // 售价（分）
    cover_url: row.cover_url, // 封面
    stock: row.stock, // 登记库存
    available: row.available, // 可售数量
    key_count: row.key_count, // 卡密总数
    delivery_note: row.delivery_note, // 发货说明
    status: row.status, // 上架位
    sort_order: row.sort_order, // 排序
    created_at: row.created_at, // 创建时间
  }; // 视图对象结束
} // productView 结束

/** 优惠码对外视图 */
function couponView(row: CouponRow) {
  return { // 返回前端可直接渲染的对象
    id: row.id, // 主键
    code: row.code, // 优惠码
    kind: row.kind, // 类型
    value: row.value, // 面值 / 折扣比例
    min_amount_cents: row.min_amount_cents, // 最低金额
    max_uses: row.max_uses, // 最大次数
    used_count: row.used_count, // 已用次数
    active: row.active === 1, // 启停布尔化
    starts_at: row.starts_at, // 生效起
    expires_at: row.expires_at, // 过期止
  }; // 视图对象结束
} // couponView 结束

/** 充值卡密对外视图 */
function cardView(row: CardRow) {
  return { // 返回前端可直接渲染的对象
    id: row.id, // 主键
    code: row.code, // 卡密码
    amount_cents: row.amount_cents, // 面额（分）
    status: row.status, // 兑换状态
    used_by: row.used_by, // 兑换人
    used_at: row.used_at, // 兑换时间
    voided: row.voided_at !== null, // 是否已作废
    voided_at: row.voided_at, // 作废时间
    created_at: row.created_at, // 生成时间
  }; // 视图对象结束
} // cardView 结束

/** VIP 套餐对外视图：perks JSON 容错解析为字符串数组 */
function planView(row: PlanRow) {
  return { // 返回前端可直接渲染的对象
    id: row.id, // 主键
    code: row.code, // 编码
    name: row.name, // 名称
    level: row.level, // 等级
    price_cents: row.price_cents, // 售价（分）
    duration_days: row.duration_days, // 有效期天数
    perks: jsonParse<string[]>(row.perks) ?? [], // 权益清单
    sort_order: row.sort_order, // 排序
    active: row.active === 1, // 启停布尔化
  }; // 视图对象结束
} // planView 结束

// ── 入参 schema ──────────────────────────────────────────────────────────────

/** 商品编码：小写字母 / 数字开头，可含连字符与下划线，3-60 位 */
const PRODUCT_CODE_RE = /^[a-z0-9][a-z0-9_-]{1,59}$/; // 编码正则常量

/** 商品创建入参 */
const productCreateSchema = z.object({
  code: z.string().regex(PRODUCT_CODE_RE, 'code must match ^[a-z0-9][a-z0-9_-]{1,59}$'), // 商品编码
  name: z.string().min(1).max(80), // 商品名
  summary: z.string().max(500).optional().default(''), // 简介
  kind: z.enum(['physical', 'virtual_auto', 'virtual_manual']), // 发货方式
  price_cents: z.number().int().min(0).max(100_000_000), // 售价（分），上限 100 万元兜底
  cover_url: z.string().max(500).nullable().optional(), // 封面，可空
  stock: z.number().int().min(0).max(1_000_000).optional().default(0), // 实物 / 人工库存
  delivery_note: z.string().max(500).optional().default(''), // 发货说明
  status: z.enum(['active', 'off']).optional().default('active'), // 上架位，默认在售
  sort_order: z.number().int().min(0).max(1000).optional().default(0), // 排序权重
  card_keys: z.array(z.string().trim().min(1).max(64)).max(500).optional().default([]), // 自动发货卡密批次
}); // productCreateSchema 结束

/** 商品修改入参：除 code 外业务字段均可局部更新，至少提供一项 */
const productUpdateSchema = z.object({
  name: z.string().min(1).max(80).optional(), // 名称
  summary: z.string().max(500).optional(), // 简介
  price_cents: z.number().int().min(0).max(100_000_000).optional(), // 售价
  cover_url: z.string().max(500).nullable().optional(), // 封面
  stock: z.number().int().min(0).max(1_000_000).optional(), // 库存
  delivery_note: z.string().max(500).optional(), // 发货说明
  status: z.enum(['active', 'off']).optional(), // 上架位
  sort_order: z.number().int().min(0).max(1000).optional(), // 排序
  card_keys: z.array(z.string().trim().min(1).max(64)).max(500).optional(), // 追加卡密批次
}).refine((value) => Object.keys(value).length > 0, { message: '至少填写一个字段' }); // 空 PATCH 判 400

/** 优惠码编码：大写字母 / 数字开头，可含连字符，2-40 位（入库统一大写） */
const COUPON_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{1,39}$/; // 优惠码正则常量

/** 优惠码创建入参 */
const couponCreateSchema = z.object({
  code: z.string().regex(COUPON_CODE_RE, 'code must match ^[A-Z0-9][A-Z0-9_-]{1,39}$'), // 优惠码
  kind: z.enum(['fixed', 'percent']), // 类型
  value: z.number().int().min(1).max(100_000_000), // 面值 / 比例
  min_amount_cents: z.number().int().min(0).max(100_000_000).optional().default(0), // 最低可用金额
  max_uses: z.number().int().min(0).max(1_000_000).optional().default(0), // 最大核销次数
  active: z.boolean().optional().default(true), // 启停，默认启用
  starts_at: z.string().nullable().optional(), // 生效起始（ISO 或日期串）
  expires_at: z.string().nullable().optional(), // 过期时间
}).refine( // 按类型收敛取值区间
  (value) => value.kind === 'fixed' || (value.value >= 1 && value.value <= 100), // percent 必须落在 1-100
  { message: '折扣优惠券比例必须在 1 到 100 之间' }, // 区间非法即 400
); // couponCreateSchema 结束

/** 优惠码修改入参：至少提供一项可改字段 */
const couponUpdateSchema = z.object({
  value: z.number().int().min(1).max(100_000_000).optional(), // 面值 / 比例
  min_amount_cents: z.number().int().min(0).max(100_000_000).optional(), // 最低金额
  max_uses: z.number().int().min(0).max(1_000_000).optional(), // 最大次数
  active: z.boolean().optional(), // 启停
  starts_at: z.string().nullable().optional(), // 生效起
  expires_at: z.string().nullable().optional(), // 过期止
}).refine((value) => Object.keys(value).length > 0, { message: '至少填写一个字段' }); // 空 PATCH 判 400

/** 卡密批次生成入参 */
const cardBatchSchema = z.object({
  amount_cents: z.number().int().min(1).max(100_000_000), // 面额（分）
  count: z.number().int().min(1).max(500), // 单次生成张数上限 500
}); // cardBatchSchema 结束

/** VIP 套餐编码：与商品编码同口径 */
const PLAN_CODE_RE = /^[a-z0-9][a-z0-9_-]{1,59}$/; // 套餐编码正则常量

/** VIP 套餐创建入参 */
const planCreateSchema = z.object({
  code: z.string().regex(PLAN_CODE_RE, 'code must match ^[a-z0-9][a-z0-9_-]{1,59}$'), // 套餐编码
  name: z.string().min(1).max(80), // 套餐名
  level: z.number().int().min(1).max(10), // 会员等级 1-10
  price_cents: z.number().int().min(0).max(100_000_000), // 售价（分）
  duration_days: z.number().int().min(1).max(3650), // 有效期天数，上限 10 年
  perks: z.array(z.string().max(80)).max(20).optional().default([]), // 权益清单
  sort_order: z.number().int().min(0).max(1000).optional().default(0), // 排序
  active: z.boolean().optional().default(true), // 启停，默认启用
}); // planCreateSchema 结束

/** VIP 套餐修改入参：至少提供一项 */
const planUpdateSchema = z.object({
  name: z.string().min(1).max(80).optional(), // 名称
  level: z.number().int().min(1).max(10).optional(), // 等级
  price_cents: z.number().int().min(0).max(100_000_000).optional(), // 售价
  duration_days: z.number().int().min(1).max(3650).optional(), // 天数
  perks: z.array(z.string().max(80)).max(20).optional(), // 权益清单
  sort_order: z.number().int().min(0).max(1000).optional(), // 排序
  active: z.boolean().optional(), // 启停
}).refine((value) => Object.keys(value).length > 0, { message: '至少填写一个字段' }); // 空 PATCH 判 400

// ── 内部辅助 ────────────────────────────────────────────────────────────────

/** 卡密码段字符集：剔除易混淆字符（0/O、1/I/L），便于人工录入 */
const CARD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 字符集常量

/** 生成一张不与现有卡密冲突的码：MIM-XXXXXXXXXX；碰撞重试有限次 */
function generateCardCode(db: Db): string {
  for (let attempt = 0; attempt < 5; attempt += 1) { // 碰撞重试上限，避免极端情况下死循环
    const body = Array.from({ length: 10 }, () => CARD_ALPHABET[randomInt(CARD_ALPHABET.length)]).join(''); // 10 位随机码段
    const code = `MIM-${body}`; // 固定前缀 + 随机段
    const exists = db.prepare('SELECT id FROM wallet_cards WHERE code = ?').get(code) as { id: string } | undefined; // 唯一键预检
    if (!exists) return code; // 未占用即可用
  } // 重试循环结束
  throw new AppError('CONFLICT', '卡密编号冲突，请重试', {}); // 极端碰撞兜底 409
} // generateCardCode 结束

/** 按商品编码加载行；不存在抛 404 */
function requireProduct(db: Db, code: string): ProductRow {
  const row = db.prepare('SELECT * FROM shop_products WHERE code = ?').get(code) as ProductRow | undefined; // 编码精确取行
  if (!row) throw new AppError('NOT_FOUND', '商品不存在', { product_code: code }); // 404
  return row; // 命中返回行
} // requireProduct 结束

/** 按优惠码加载行；不存在抛 404 */
function requireCoupon(db: Db, code: string): CouponRow {
  const row = db.prepare('SELECT * FROM coupons WHERE code = ?').get(code) as CouponRow | undefined; // 编码精确取行
  if (!row) throw new AppError('NOT_FOUND', '优惠券不存在', { coupon_code: code }); // 404
  return row; // 命中返回行
} // requireCoupon 结束

/** 按套餐编码加载行；不存在抛 404 */
function requirePlan(db: Db, code: string): PlanRow {
  const row = db.prepare('SELECT * FROM vip_plans WHERE code = ?').get(code) as PlanRow | undefined; // 编码精确取行
  if (!row) throw new AppError('NOT_FOUND', 'VIP 套餐不存在', { plan_code: code }); // 404
  return row; // 命中返回行
} // requirePlan 结束

/** 统计某商品是否已被订单引用（有引用禁止删除，保护成交历史） */
function productOrderCount(db: Db, productId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS total FROM shop_orders WHERE product_id = ?').get(productId) as { total: number }; // 计数一行
  return row.total; // 返回引用条数
} // productOrderCount 结束

/** 统计某优惠码是否已被核销引用（有引用禁止删除，保留对账记录） */
function couponRedemptionCount(db: Db, couponId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS total FROM coupon_redemptions WHERE coupon_id = ?').get(couponId) as { total: number }; // 计数一行
  return row.total; // 返回引用条数
} // couponRedemptionCount 结束

/** 统计某套餐是否仍有生效 / 历史会员归属（有引用禁止删除） */
function planMembershipCount(db: Db, planId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS total FROM vip_memberships WHERE plan_id = ?').get(planId) as { total: number }; // 计数一行
  return row.total; // 返回引用条数
} // planMembershipCount 结束

/** 把追加的卡密批次写入指定商品；空列表直接跳过 */
function insertCardKeyBatch(db: Db, productId: string, keys: string[], now: string): void {
  const uniqueKeys = [...new Set(keys.map((key) => key.trim()).filter(Boolean))]; // 去重去空
  if (uniqueKeys.length === 0) return; // 无批次可写
  const insert = db.prepare('INSERT OR IGNORE INTO shop_card_keys (id, product_id, code, status, created_at) VALUES (?, ?, ?, \'unused\', ?)'); // 幂等插入
  for (const key of uniqueKeys) { // 逐条写入，重复码由 UNIQUE 约束忽略
    insert.run(uuidv7(), productId, key, now); // 绑定主键、商品、卡密与时间
  } // 批次循环结束
} // insertCardKeyBatch 结束

/** 分页参数收敛：limit 1-200，offset ≥ 0；非法数字回落缺省值 */
function parsePagination(req: Request, fallbackLimit = 50): { limit: number; offset: number } { // 只读分页辅助
  const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? fallbackLimit) || fallbackLimit)); // 每页条数封顶 200
  const offset = Math.max(0, Number(req.query.offset ?? 0) || 0); // 偏移量不为负
  return { limit, offset }; // 交出收敛后的分页参数
} // parsePagination 结束

// ── 路由装配 ─────────────────────────────────────────────────────────────────

export function createShopAdminRouter(deps: ApiDeps): Router { // 导出工厂：对外暴露装配入口
  const router = Router(); // 独立 Router，避免影响其它命名空间的注册顺序
  const db = deps.db; // 依赖提升为局部变量，处理器内少一次属性访问
  const perm = requirePermission('commerce:write'); // 本面全部写读操作共用交易权限点
  router.use(createMallRouter(deps)); // 全量商城目录 /mall/*：公开只读，先于下方 commerce:write 写端点挂载

  // ── 商品 ──────────────────────────────────────────────────────────────────

  /** GET /admin/shop/products — 商品列表（含下架），支持 q/status/kind 筛选与分页，附可售数量与卡密总数 */
  router.get('/admin/shop/products', perm, (req, res) => {
    const q = String(req.query.q ?? '').trim().slice(0, 64); // 关键字最长 64，与用户列表同上限
    const status = typeof req.query.status === 'string' ? req.query.status : ''; // 上架位筛选
    const kind = typeof req.query.kind === 'string' ? req.query.kind : ''; // 发货方式筛选
    const { limit, offset } = parsePagination(req); // 分页收敛
    const where: string[] = []; // 动态条件
    const params: unknown[] = []; // 绑定值
    if (q) { where.push('(p.name LIKE ? OR p.code LIKE ?)'); const like = `%${q}%`; params.push(like, like); } // 名称 / 编码模糊匹配
    if (status) { where.push('p.status = ?'); params.push(status); } // 上架位精确匹配
    if (kind) { where.push('p.kind = ?'); params.push(kind); } // 发货方式精确匹配
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''; // 无条件全量
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM shop_products p${whereSql}`).get(...params) as { n: number }).n; // 同条件真实总数
    const rows = db.prepare(
      `SELECT p.*,
              CASE WHEN p.kind = 'virtual_auto'
                THEN (SELECT COUNT(*) FROM shop_card_keys k WHERE k.product_id = p.id AND k.status = 'unused')
                ELSE p.stock END AS available,
              (SELECT COUNT(*) FROM shop_card_keys k WHERE k.product_id = p.id) AS key_count
         FROM shop_products p${whereSql}
        ORDER BY p.sort_order, p.code
        LIMIT ? OFFSET ?`, // 排序权重优先，其次编码保证输出稳定
    ).all(...params, limit, offset) as ProductRow[]; // 当页商品
    res.json({ products: rows.map(productView), total, limit, offset }); // 列表 + 总数 + 分页回显
  }); // GET 商品列表结束

  /** POST /admin/shop/products — 新建商品；自动发货商品可随单录入卡密批次 */
  router.post('/admin/shop/products', perm, (req, res) => {
    const body = parse(productCreateSchema, req.body); // 先校验入参形态，非法直接 400
    if (body.kind !== 'virtual_auto' && body.card_keys.length > 0) { // 非自动发货商品挂卡密无意义
      throw new AppError('VALIDATION_FAILED', '卡密仅适用于自动发货虚拟商品', { field: 'card_keys' }); // 400
    } // 卡密适用范围校验结束
    const dup = db.prepare('SELECT id FROM shop_products WHERE code = ?').get(body.code) as { id: string } | undefined; // 唯一键预检
    if (dup) throw new AppError('CONFLICT', '商品标识已存在', { product_code: body.code }); // 409
    const now = clockOf(deps); // 统一时间源
    const productId = uuidv7(); // 新商品主键
    const createProduct = db.transaction(() => { // 商品主体与卡密批次同批生效
      db.prepare(
        `INSERT INTO shop_products (id, code, name, summary, kind, price_cents, cover_url, stock, delivery_note, status, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        productId, body.code, body.name, body.summary, body.kind, body.price_cents,
        body.cover_url ?? null, body.stock, body.delivery_note, body.status, body.sort_order, now,
      ); // 写入商品主体
      if (body.kind === 'virtual_auto') insertCardKeyBatch(db, productId, body.card_keys, now); // 自动发货：落卡密批次
    }); // 事务定义结束
    createProduct(); // 执行事务
    const created = db.prepare('SELECT * FROM shop_products WHERE id = ?').get(productId) as ProductRow; // 回读完整行
    res.status(201).json({ product: productView({ ...created, available: created.kind === 'virtual_auto' ? body.card_keys.length : created.stock, key_count: body.card_keys.length }) }); // 回传创建视图
  }); // POST 商品结束

  /** PUT /admin/shop/products/:code — 局部更新商品；编码不可改，可追加卡密批次 */
  router.put('/admin/shop/products/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requireProduct(db, code); // 存在性 + 取行
    const body = parse(productUpdateSchema, req.body); // 校验可改字段
    if (body.card_keys !== undefined && existing.kind !== 'virtual_auto') { // 追加批次同样只对自动发货生效
      throw new AppError('VALIDATION_FAILED', '卡密仅适用于自动发货虚拟商品', { field: 'card_keys' }); // 400
    } // 批次适用范围校验结束
    const now = clockOf(deps); // 统一时间源
    const sets: string[] = []; // SET 子句列清单
    const values: unknown[] = []; // 与 SET 对齐的绑定值
    if (body.name !== undefined) { sets.push('name = ?'); values.push(body.name); } // 名称
    if (body.summary !== undefined) { sets.push('summary = ?'); values.push(body.summary); } // 简介
    if (body.price_cents !== undefined) { sets.push('price_cents = ?'); values.push(body.price_cents); } // 售价
    if (body.cover_url !== undefined) { sets.push('cover_url = ?'); values.push(body.cover_url ?? null); } // 封面
    if (body.stock !== undefined) { sets.push('stock = ?'); values.push(body.stock); } // 库存
    if (body.delivery_note !== undefined) { sets.push('delivery_note = ?'); values.push(body.delivery_note); } // 发货说明
    if (body.status !== undefined) { sets.push('status = ?'); values.push(body.status); } // 上架位
    if (body.sort_order !== undefined) { sets.push('sort_order = ?'); values.push(body.sort_order); } // 排序
    const updateProduct = db.transaction(() => { // 字段更新与卡密追加同事务
      if (sets.length > 0) { // 有字段变更才执行 UPDATE
        db.prepare(`UPDATE shop_products SET ${sets.join(', ')} WHERE id = ?`).run(...values, existing.id); // 列名全部来自代码常量，无注入风险
      } // 字段更新结束
      if (body.card_keys !== undefined) insertCardKeyBatch(db, existing.id, body.card_keys, now); // 追加卡密批次
    }); // 事务定义结束
    if (body.price_cents !== undefined && body.price_cents !== existing.price_cents) { // 仅售价实际变化时才记改价审计，避免普通编辑刷屏
      audited(db, auditActor(req), { action: 'product.price_change', targetType: 'product', targetId: code, detail: { from_cents: existing.price_cents, to_cents: body.price_cents } }, updateProduct); // 改价成功 / 失败都留痕
    } else { // 条件不成立的备选分支
      updateProduct(); // 非改价编辑保持原路径
    } // 审计分支结束
    const updated = db.prepare('SELECT * FROM shop_products WHERE id = ?').get(existing.id) as ProductRow; // 回读
    const available = updated.kind === 'virtual_auto'
      ? (db.prepare("SELECT COUNT(*) AS n FROM shop_card_keys WHERE product_id = ? AND status = 'unused'").get(updated.id) as { n: number }).n
      : updated.stock; // 可售数量按发货方式口径计算
    const keyCount = (db.prepare('SELECT COUNT(*) AS n FROM shop_card_keys WHERE product_id = ?').get(updated.id) as { n: number }).n; // 卡密总数
    res.json({ product: productView({ ...updated, available, key_count: keyCount }) }); // 回传更新视图
  }); // PUT 商品结束

  /** DELETE /admin/shop/products/:code — 删除商品；已有订单引用时 409 保护历史 */
  router.delete('/admin/shop/products/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requireProduct(db, code); // 存在性 + 取行
    const orders = productOrderCount(db, existing.id); // 订单引用计数
    if (orders > 0) { // 仍被成交订单引用
      throw new AppError('CONFLICT', '商品已被订单引用，不可删除', { product_code: code, orders }); // 409
    } // 引用保护结束
    const removeProduct = db.transaction(() => { // 先清卡密库存，再删商品主体
      db.prepare('DELETE FROM shop_card_keys WHERE product_id = ?').run(existing.id); // 卡密随商品一并移除
      db.prepare('DELETE FROM shop_products WHERE id = ?').run(existing.id); // 删除商品行
    }); // 事务定义结束
    removeProduct(); // 执行事务
    res.json({ code, deleted: true }); // 明确告知删除成功
  }); // DELETE 商品结束

  // ── 优惠码 ────────────────────────────────────────────────────────────────

  /** GET /admin/coupons — 优惠码列表（含停用与已用完），支持 code/active 筛选与分页 */
  router.get('/admin/coupons', perm, (req, res) => {
    const code = String(req.query.code ?? '').trim().slice(0, 40); // 编码关键字最长 40
    const activeRaw = req.query.active; // 启停筛选：未传不过滤，传 1/true 启用，其余停用
    const active = activeRaw === undefined ? null : activeRaw === '1' || activeRaw === 'true'; // 布尔归一
    const { limit, offset } = parsePagination(req); // 分页收敛
    const where: string[] = []; // 动态条件
    const params: unknown[] = []; // 绑定值
    if (code) { where.push('code LIKE ?'); params.push(`%${code}%`); } // 编码模糊匹配
    if (active !== null) { where.push('active = ?'); params.push(active ? 1 : 0); } // 启停精确匹配
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''; // 无条件全量
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM coupons${whereSql}`).get(...params) as { n: number }).n; // 同条件真实总数
    const rows = db.prepare(`SELECT * FROM coupons${whereSql} ORDER BY code LIMIT ? OFFSET ?`).all(...params, limit, offset) as CouponRow[]; // 编码排序 + 分页
    res.json({ coupons: rows.map(couponView), total, limit, offset }); // 列表 + 总数 + 分页回显
  }); // GET 优惠码列表结束

  /** POST /admin/coupons — 新建优惠码；code 入库统一大写 */
  router.post('/admin/coupons', perm, (req, res) => {
    const body = parse(couponCreateSchema, req.body); // 校验入参
    const code = body.code.toUpperCase(); // 归一为大写，避免大小写双码
    const dup = db.prepare('SELECT id FROM coupons WHERE code = ?').get(code) as { id: string } | undefined; // 唯一键预检
    if (dup) throw new AppError('CONFLICT', '优惠券标识已存在', { coupon_code: code }); // 409
    const now = clockOf(deps); // 统一时间源（表无 created_at 列，时间仅用于审计上下文）
    void now; // 优惠码表结构不含时间列，保留时钟入口便于后续扩展
    const couponId = uuidv7(); // 新优惠码主键
    db.prepare(
      `INSERT INTO coupons (id, code, kind, value, min_amount_cents, max_uses, used_count, active, starts_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(couponId, code, body.kind, body.value, body.min_amount_cents, body.max_uses, body.active ? 1 : 0, body.starts_at ?? null, body.expires_at ?? null); // 写入主体
    const created = db.prepare('SELECT * FROM coupons WHERE id = ?').get(couponId) as CouponRow; // 回读
    res.status(201).json({ coupon: couponView(created) }); // 回传创建视图
  }); // POST 优惠码结束

  /** PATCH /admin/coupons/:code — 局部更新优惠码（面值 / 门槛 / 次数 / 启停 / 有效期） */
  router.patch('/admin/coupons/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requireCoupon(db, code); // 存在性 + 取行
    const body = parse(couponUpdateSchema, req.body); // 校验可改字段
    if (body.value !== undefined && existing.kind === 'percent' && (body.value < 1 || body.value > 100)) { // 条件判断：成立时进入该分支
      throw new AppError('VALIDATION_FAILED', '折扣优惠券比例必须在 1 到 100 之间', { field: 'value' }); // 比例类型区间守卫
    } // percent 区间校验结束
    const sets: string[] = []; // SET 列清单
    const values: unknown[] = []; // 绑定值
    if (body.value !== undefined) { sets.push('value = ?'); values.push(body.value); } // 面值 / 比例
    if (body.min_amount_cents !== undefined) { sets.push('min_amount_cents = ?'); values.push(body.min_amount_cents); } // 门槛
    if (body.max_uses !== undefined) { sets.push('max_uses = ?'); values.push(body.max_uses); } // 最大次数
    if (body.active !== undefined) { sets.push('active = ?'); values.push(body.active ? 1 : 0); } // 启停
    if (body.starts_at !== undefined) { sets.push('starts_at = ?'); values.push(body.starts_at ?? null); } // 生效起
    if (body.expires_at !== undefined) { sets.push('expires_at = ?'); values.push(body.expires_at ?? null); } // 过期止
    if (sets.length > 0) db.prepare(`UPDATE coupons SET ${sets.join(', ')} WHERE id = ?`).run(...values, existing.id); // 动态拼 SET，列名来自常量
    const updated = db.prepare('SELECT * FROM coupons WHERE id = ?').get(existing.id) as CouponRow; // 回读
    res.json({ coupon: couponView(updated) }); // 回传更新视图
  }); // PATCH 优惠码结束

  /** DELETE /admin/coupons/:code — 删除优惠码；已被核销引用时 409 保留对账记录 */
  router.delete('/admin/coupons/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requireCoupon(db, code); // 存在性 + 取行
    const redemptions = couponRedemptionCount(db, existing.id); // 核销引用计数
    if (redemptions > 0) { // 已有成交核销记录
      throw new AppError('CONFLICT', '优惠券已被核销记录引用', { coupon_code: code, redemptions }); // 409
    } // 引用保护结束
    db.prepare('DELETE FROM coupons WHERE id = ?').run(existing.id); // 删除优惠码
    res.json({ code, deleted: true }); // 明确告知删除成功
  }); // DELETE 优惠码结束

  // ── 充值卡密 ──────────────────────────────────────────────────────────────

  /** POST /admin/cards/batch — 批量生成充值卡密，返回本批生成的全部码 */
  router.post('/admin/cards/batch', perm, (req, res) => {
    const body = parse(cardBatchSchema, req.body); // 校验面额与张数
    const now = clockOf(deps); // 统一时间源
    const created: CardRow[] = []; // 本批回读行集合
    const batch = db.transaction(() => { // 整批同事务：任一码碰撞 / 写入失败整体回滚
      for (let i = 0; i < body.count; i += 1) { // 逐张生成
        const code = generateCardCode(db); // 取不冲突的码
        const id = uuidv7(); // 主键
        db.prepare('INSERT INTO wallet_cards (id, code, amount_cents, status, used_by, used_at, voided_at, created_at) VALUES (?, ?, ?, \'unused\', NULL, NULL, NULL, ?)')
          .run(id, code, body.amount_cents, now); // 写入未使用卡密
        created.push({ id, code, amount_cents: body.amount_cents, status: 'unused', used_by: null, used_at: null, voided_at: null, created_at: now }); // 纳入回读集合
      } // 批次循环结束
    }); // 事务定义结束
    batch(); // 执行事务
    res.status(201).json({ cards: created.map(cardView), count: created.length }); // 回传本批卡密视图
  }); // POST 卡密批次结束

  /** GET /admin/cards — 卡密列表（默认最近 500 张）+ 用量统计；支持 status 筛选与分页。不开放卡密明文批量导出 */
  router.get('/admin/cards', perm, (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : ''; // unused/used/voided，缺省全部
    const { limit, offset } = parsePagination(req, 500); // 分页收敛，沿用 500 上限
    const where: string[] = []; // 动态条件
    const params: unknown[] = []; // 绑定值（当前状态枚举均为代码常量，无外部插值）
    if (status === 'unused') { where.push("status = 'unused' AND voided_at IS NULL"); } // 未使用且未作废
    else if (status === 'used') { where.push("status = 'used'"); } // 已兑换
    else if (status === 'voided') { where.push('voided_at IS NOT NULL'); } // 已作废
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''; // 无条件全量
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM wallet_cards${whereSql}`).get(...params) as { n: number }).n; // 同状态真实总数
    const rows = db.prepare(`SELECT * FROM wallet_cards${whereSql} ORDER BY created_at DESC, code LIMIT ? OFFSET ?`).all(...params, limit, offset) as CardRow[]; // 倒序取当页
    const stats = db.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'unused' AND voided_at IS NULL THEN 1 ELSE 0 END) AS unused,
         SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) AS used,
         SUM(CASE WHEN voided_at IS NOT NULL THEN 1 ELSE 0 END) AS voided
       FROM wallet_cards`,
    ).get() as { total: number; unused: number; used: number; voided: number }; // 聚合统计一行（口径不变，跨全量卡密）
    res.json({ cards: rows.map(cardView), stats, total, limit, offset }); // 列表 + 统计 + 总数 + 分页回显
  }); // GET 卡密列表结束

  /** POST /admin/cards/:code/void — 作废未使用卡密；已兑换不可作废，重复作废幂等 200 */
  router.post('/admin/cards/:code/void', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const row = db.prepare('SELECT * FROM wallet_cards WHERE code = ?').get(code) as CardRow | undefined; // 按码精确取行
    if (!row) throw new AppError('NOT_FOUND', '卡密不存在', { card_code: code }); // 404
    if (row.status === 'used') { // 已兑换：金额已入钱包，不可回滚作废
      throw new AppError('CONFLICT', '已使用的卡密不可作废', { card_code: code }); // 409
    } // 已用保护结束
    if (row.voided_at === null) { // 尚未作废才写留痕，已作废直接回放当前状态
      db.prepare('UPDATE wallet_cards SET voided_at = ? WHERE id = ?').run(clockOf(deps), row.id); // 写作废时间
    } // 幂等分支结束
    const updated = db.prepare('SELECT * FROM wallet_cards WHERE id = ?').get(row.id) as CardRow; // 回读
    res.json({ card: cardView(updated) }); // 回传卡密视图
  }); // POST 卡密作废结束

  /** DELETE /admin/cards/:code — 物理删除未使用或已作废卡密；已兑换不可删（资金已入账，台账必须保留） */
  router.delete('/admin/cards/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const row = db.prepare('SELECT * FROM wallet_cards WHERE code = ?').get(code) as CardRow | undefined; // 按码精确取行
    if (!row) throw new AppError('NOT_FOUND', '卡密不存在', { card_code: code }); // 404
    if (row.status === 'used') { // 已兑换：对应一笔真实入账，删除会破坏对账
      throw new AppError('CONFLICT', '已使用的卡密不可删除', { card_code: code }); // 409
    } // 已用保护结束
    audited(db, auditActor(req), { // 删除属破坏性操作，必须留痕
      action: 'card.delete',
      targetType: 'card',
      targetId: code,
      detail: { amount_cents: row.amount_cents, voided: row.voided_at !== null, created_at: row.created_at }, // 只记台账摘要，不记兑换人
    }, () => {
      const info = db.prepare('DELETE FROM wallet_cards WHERE id = ?').run(row.id); // 物理清除
      if (info.changes === 0) throw new AppError('NOT_FOUND', '卡密不存在', { card_code: code }); // 并发删除时保持 404 语义
    }); // 审计包装结束
    res.json({ code, deleted: true }); // 明确告知删除成功
  }); // DELETE 卡密结束

  // ── VIP 套餐 ─────────────────────────────────────────────────────────────

  /** GET /admin/vip/plans — 套餐全量列表（含停用） */
  router.get('/admin/vip/plans', perm, (_req, res) => {
    const rows = db.prepare('SELECT * FROM vip_plans ORDER BY sort_order, level, code').all() as PlanRow[]; // 排序权重 + 等级稳定输出
    res.json({ plans: rows.map(planView) }); // 统一包一层 plans 字段
  }); // GET 套餐列表结束

  /** POST /admin/vip/plans — 新建 VIP 套餐 */
  router.post('/admin/vip/plans', perm, (req, res) => {
    const body = parse(planCreateSchema, req.body); // 校验入参
    const dup = db.prepare('SELECT id FROM vip_plans WHERE code = ?').get(body.code) as { id: string } | undefined; // 唯一键预检
    if (dup) throw new AppError('CONFLICT', 'VIP 套餐标识已存在', { plan_code: body.code }); // 409
    const planId = uuidv7(); // 新套餐主键
    audited(db, auditActor(req), { action: 'plan.create', targetType: 'plan', targetId: body.code, detail: { name: body.name, price_cents: body.price_cents, duration_days: body.duration_days } }, () => db.prepare(
      `INSERT INTO vip_plans (id, code, name, level, price_cents, duration_days, perks, sort_order, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(planId, body.code, body.name, body.level, body.price_cents, body.duration_days, JSON.stringify(body.perks), body.sort_order, body.active ? 1 : 0)); // 写入主体并留痕
    const created = db.prepare('SELECT * FROM vip_plans WHERE id = ?').get(planId) as PlanRow; // 回读
    res.status(201).json({ plan: planView(created) }); // 回传创建视图
  }); // POST 套餐结束

  /** PUT /admin/vip/plans/:code — 局部更新套餐；编码不可改 */
  router.put('/admin/vip/plans/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requirePlan(db, code); // 存在性 + 取行
    const body = parse(planUpdateSchema, req.body); // 校验可改字段
    const sets: string[] = []; // SET 列清单
    const values: unknown[] = []; // 绑定值
    if (body.name !== undefined) { sets.push('name = ?'); values.push(body.name); } // 名称
    if (body.level !== undefined) { sets.push('level = ?'); values.push(body.level); } // 等级
    if (body.price_cents !== undefined) { sets.push('price_cents = ?'); values.push(body.price_cents); } // 售价
    if (body.duration_days !== undefined) { sets.push('duration_days = ?'); values.push(body.duration_days); } // 天数
    if (body.perks !== undefined) { sets.push('perks = ?'); values.push(JSON.stringify(body.perks)); } // 权益清单序列化
    if (body.sort_order !== undefined) { sets.push('sort_order = ?'); values.push(body.sort_order); } // 排序
    if (body.active !== undefined) { sets.push('active = ?'); values.push(body.active ? 1 : 0); } // 启停
    if (sets.length > 0) db.prepare(`UPDATE vip_plans SET ${sets.join(', ')} WHERE id = ?`).run(...values, existing.id); // 动态拼 SET，列名来自常量
    const updated = db.prepare('SELECT * FROM vip_plans WHERE id = ?').get(existing.id) as PlanRow; // 回读
    res.json({ plan: planView(updated) }); // 回传更新视图
  }); // PUT 套餐结束

  /** DELETE /admin/vip/plans/:code — 删除套餐；仍有会员归属时 409 保护历史 */
  router.delete('/admin/vip/plans/:code', perm, (req, res) => {
    const code = pathParam(req, 'code'); // 取路径参数
    const existing = requirePlan(db, code); // 存在性 + 取行
    const memberships = planMembershipCount(db, existing.id); // 会员引用计数
    if (memberships > 0) { // 仍有历史 / 生效会员
      throw new AppError('CONFLICT', 'VIP 套餐已被会员记录引用', { plan_code: code, memberships }); // 409
    } // 引用保护结束
    audited(db, auditActor(req), { action: 'plan.delete', targetType: 'plan', targetId: code, detail: { name: existing.name, price_cents: existing.price_cents } }, () => db.prepare('DELETE FROM vip_plans WHERE id = ?').run(existing.id)); // 删除并留痕
    res.json({ code, deleted: true }); // 明确告知删除成功
  }); // DELETE 套餐结束

  // ── 发货 ──────────────────────────────────────────────────────────────────

  /** GET /admin/shop/orders — 订单列表：按发货 / 售后状态筛选，供后台待办视图；total 为同 WHERE 真实 COUNT */
  router.get('/admin/shop/orders', perm, (req, res) => {
    const status = String(req.query.status ?? 'to_ship'); // 默认只看待发货
    const { limit, offset } = parsePagination(req); // 分页收敛，上限 200
    const where: string[] = []; // 动态条件
    if (status === 'to_ship') { // 已支付、实物、未建发货单
      where.push("o.status = 'paid' AND o.delivery_kind = 'physical' AND s.id IS NULL");
    } else if (status === 'shipped') { // 已建发货单、未签收
      where.push("s.status IN ('pending','picked','transit')");
    } else if (status === 'delivered') { // 已签收
      where.push("s.status = 'delivered'");
    } else if (status === 'pending_payment') { // 待支付
      where.push("o.status = 'pending'");
    } else if (status === 'refunded') { // 已退款
      where.push("o.status = 'refunded'");
    } // 其它值按全部处理
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''; // 无筛选则全量
    const total = (db.prepare(
      `SELECT COUNT(*) AS n FROM shop_orders o
         JOIN shop_products p ON p.id = o.product_id
         LEFT JOIN users u ON u.id = o.user_id
         LEFT JOIN shipments s ON s.order_id = o.id
        ${whereSql}`,
    ).get() as { n: number }).n; // 同条件真实总数
    const rows = db.prepare(
      `SELECT o.id, o.user_id, o.quantity, o.payable_cents, o.status, o.delivery_kind, o.shipping_json,
              o.created_at, o.paid_at, o.delivered_at, p.code AS product_code, p.name AS product_name,
              u.display_name AS user_nickname,
              s.id AS shipment_id, s.carrier, s.tracking_no, s.status AS shipment_status, s.updated_at AS shipped_at,
              (SELECT COUNT(*) FROM after_sales_requests a WHERE a.order_id = o.id AND a.status = 'pending') AS after_sales_pending
         FROM shop_orders o
         JOIN shop_products p ON p.id = o.product_id
         LEFT JOIN users u ON u.id = o.user_id
         LEFT JOIN shipments s ON s.order_id = o.id
        ${whereSql}
        ORDER BY o.created_at DESC
        LIMIT ? OFFSET ?`,
    ).all(limit, offset) as Array<Record<string, unknown>>; // 订单 + 物流 + 售后计数
    res.json({ items: rows.map(orderView), total, offset, limit }); // 统一视图 + 真实总数 + 分页回显
  });

  /** POST /admin/shop/orders/:id/shipments — 填物流公司与单号，建发货单并推进为已发货 */
  router.post('/admin/shop/orders/:id/shipments', perm, (req, res) => {
    const body = parse(
      z.object({
        carrier: z.string().min(1).max(40), // 物流公司
        tracking_no: z.string().min(1).max(80), // 运单号
        status: z.enum(['pending', 'picked', 'transit']).optional(), // 默认中转
        note: z.string().max(200).optional(), // 首个轨迹备注
      }),
      req.body,
    );
    const order = db.prepare('SELECT id, status, delivery_kind FROM shop_orders WHERE id = ?').get(pathParam(req, 'id')) as
      | { id: string; status: string; delivery_kind: string }
      | undefined;
    if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 条件判断：成立时进入该分支
    if (order.delivery_kind !== 'physical') throw new AppError('VALIDATION_FAILED', '仅实物订单需要发货'); // 条件判断：成立时进入该分支
    if (order.status !== 'paid' && order.status !== 'delivered') throw new AppError('CONFLICT', '订单当前状态不可发货', { status: order.status }); // 条件判断：成立时进入该分支
    if (db.prepare('SELECT 1 AS ok FROM shipments WHERE order_id = ?').get(order.id)) throw new AppError('CONFLICT', '该订单已存在发货记录'); // 条件判断：成立时进入该分支
    const now = clockOf(deps);
    const id = uuidv7();
    const status = body.status ?? 'transit';
    db.prepare(
      `INSERT INTO shipments (id, order_id, carrier, tracking_no, status, events_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, order.id, body.carrier, body.tracking_no, status, JSON.stringify([{ status, at: now, note: body.note ?? '已录入运单' }]), now, now);
    res.status(201).json({ shipment: { id, order_id: order.id, carrier: body.carrier, tracking_no: body.tracking_no, status: status, created_at: now, updated_at: now } });
  });

  /** GET /admin/shipments/:id — 物流轨迹只读；events_json 解析失败降级 events: []，无单 404 */
  router.get('/admin/shipments/:id', perm, (req, res) => {
    const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(pathParam(req, 'id')) as
      | { id: string; order_id: string; carrier: string; tracking_no: string; status: string; events_json: string; updated_at: string }
      | undefined; // 按主键取发货单
    if (!shipment) throw new AppError('NOT_FOUND', '发货记录不存在'); // 404：无此发货单
    const rawEvents = jsonParse<Array<Record<string, unknown>>>(shipment.events_json) ?? []; // 容错解析历史轨迹，脏数据降级空数组
    const events = rawEvents.map((entry) => ({ // 轨迹归一对外视图：兼容旧条目 status 字段
      at: typeof entry.at === 'string' ? entry.at : null, // 轨迹时间
      event: typeof entry.event === 'string' ? entry.event : (typeof entry.status === 'string' ? entry.status : ''), // 事件状态
      note: typeof entry.note === 'string' ? entry.note : null, // 轨迹备注
    })); // 映射结束
    res.json({ // 只读轨迹响应
      shipment: { // 发货单视图
        id: shipment.id, // 主键
        order_id: shipment.order_id, // 关联订单
        carrier: shipment.carrier, // 物流公司
        tracking_no: shipment.tracking_no, // 运单号
        status: shipment.status, // 当前物流状态
        updated_at: shipment.updated_at, // 最近更新时间
        events, // 轨迹明细
      }, // 发货单视图结束
    }); // 响应结束
  }); // GET 物流轨迹结束

  /** PATCH /admin/shipments/:id — 推进物流状态；delivered 同步订单为已签收 */
  router.patch('/admin/shipments/:id', perm, (req, res) => {
    const body = parse(
      z.object({
        status: z.enum(['pending', 'picked', 'transit', 'delivered', 'exception']),
        note: z.string().max(200).optional(),
      }),
      req.body,
    );
    const shipment = db.prepare('SELECT * FROM shipments WHERE id = ?').get(pathParam(req, 'id')) as
      | { id: string; order_id: string; status: string; events_json: string }
      | undefined;
    if (!shipment) throw new AppError('NOT_FOUND', '发货记录不存在'); // 条件判断：成立时进入该分支
    const now = clockOf(deps);
    const events = jsonParse<Array<Record<string, unknown>>>(shipment.events_json) ?? []; // 容错解析历史轨迹
    events.push({ status: body.status, at: now, note: body.note ?? '' });
    db.transaction(() => {
      db.prepare('UPDATE shipments SET status = ?, events_json = ?, updated_at = ? WHERE id = ?').run(body.status, JSON.stringify(events), now, shipment.id);
      if (body.status === 'delivered') { // 签收 → 订单落 delivered
        db.prepare("UPDATE shop_orders SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'paid'").run(now, shipment.order_id);
      } // 签收同步结束
    })();
    res.json({ id: shipment.id, status: body.status, updated_at: now });
  });

  // ── 售后 ──────────────────────────────────────────────────────────────────

  /** GET /admin/after-sales — 售后申请列表，默认待处理；补 offset 与真实 total */
  router.get('/admin/after-sales', perm, (req, res) => {
    const status = String(req.query.status ?? 'pending'); // 缺省 pending；all 为全部
    const { limit, offset } = parsePagination(req, 200); // 分页收敛，沿用 200 上限
    const where: string[] = []; // 动态条件
    const params: unknown[] = []; // 绑定值
    if (status !== 'all') { where.push('a.status = ?'); params.push(status); } // 状态精确筛选
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''; // all 不过滤
    const total = (db.prepare(
      `SELECT COUNT(*) AS n FROM after_sales_requests a
         JOIN shop_orders o ON o.id = a.order_id
         JOIN shop_products p ON p.id = o.product_id
         LEFT JOIN users u ON u.id = a.user_id
        ${whereSql}`,
    ).get(...params) as { n: number }).n; // 同条件真实总数
    const rows = db.prepare(
      `SELECT a.*, o.payable_cents, o.status AS order_status, o.delivery_kind,
              p.name AS product_name, u.display_name AS user_nickname
         FROM after_sales_requests a
         JOIN shop_orders o ON o.id = a.order_id
         JOIN shop_products p ON p.id = o.product_id
         LEFT JOIN users u ON u.id = a.user_id
        ${whereSql}
        ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Array<Record<string, unknown>>; // 当页售后单
    res.json({ items: rows, total, offset, limit }); // 列表 + 总数 + 分页回显
  });

  /** POST /admin/after-sales/:id/handle — 同意即退款入余额；驳回仅留痕 */
  router.post('/admin/after-sales/:id/handle', perm, (req, res) => {
    const body = parse(
      z.object({
        action: z.enum(['approve', 'reject']),
        note: z.string().max(300).optional(),
      }),
      req.body,
    );
    const request = db.prepare('SELECT * FROM after_sales_requests WHERE id = ?').get(pathParam(req, 'id')) as
      | { id: string; order_id: string; user_id: string; status: string }
      | undefined;
    if (!request) throw new AppError('NOT_FOUND', '未找到售后申请'); // 条件判断：成立时进入该分支
    if (request.status !== 'pending') throw new AppError('CONFLICT', '售后申请已处理', { status: request.status }); // 条件判断：成立时进入该分支
    const now = clockOf(deps);
    db.transaction(() => {
      db.prepare('UPDATE after_sales_requests SET status = ?, admin_note = ?, handled_by = ?, handled_at = ?, updated_at = ? WHERE id = ? AND status = \'pending\'')
        .run(body.action === 'approve' ? 'approved' : 'rejected', body.note ?? null, req.user?.id ?? null, now, now, request.id);
      if (body.action === 'approve') { // 同意退款：余额入账 + 订单置 refunded，保证只退一次
        const order = db.prepare('SELECT status, payable_cents FROM shop_orders WHERE id = ?').get(request.order_id) as
          | { status: string; payable_cents: number }
          | undefined;
        if (!order) throw new AppError('NOT_FOUND', '订单不存在'); // 条件判断：成立时进入该分支
        if (order.status === 'refunded') throw new AppError('CONFLICT', '订单已退款'); // 条件判断：成立时进入该分支
        db.prepare('INSERT OR IGNORE INTO wallets (user_id, balance_cents, points, updated_at) VALUES (?, 0, 0, ?)').run(request.user_id, now);
        db.prepare('UPDATE wallets SET balance_cents = balance_cents + ?, updated_at = ? WHERE user_id = ?').run(order.payable_cents, now, request.user_id);
        db.prepare(
          `INSERT INTO wallet_transactions (id, user_id, kind, amount_cents, ref_type, ref_id, note, created_at)
           VALUES (?, ?, 'refund', ?, 'shop_order', ?, ?, ?)`,
        ).run(uuidv7(), request.user_id, order.payable_cents, request.order_id, `售后退款（申请 ${request.id}）`, now);
        db.prepare("UPDATE shop_orders SET status = 'refunded' WHERE id = ?").run(request.order_id);
      } // 退款分支结束
    })();
    res.json({ id: request.id, status: body.action === 'approve' ? 'approved' : 'rejected' });
  });

  return router; // 返回装配完成的管理面路由
} // createShopAdminRouter 结束

/** 后台订单视图：把 shipping_json 与物流字段摊平，前端无需二次解析 */
function orderView(row: Record<string, unknown>) {
  return { // 组装返回对象
    ...row,
    shipping: row.shipping_json ? jsonParse<Record<string, unknown>>(String(row.shipping_json)) : null,
  };
}

