/**
 * 商城目录与部署汇总只读路由（Hono + D1 版，对应 Node 版 `routes/mall.ts` / `routes/deployments.ts`）。
 *
 * 路由一览（/api/v1 前缀由 app.ts 统一挂载）：
 *   GET /mall/overview          商品总数、一级类目覆盖、图片可用性、最近同步批次（公开只读）
 *   GET /mall/categories        三级类目树（默认全部，可用 level=1|2|3 过滤）（公开只读）
 *   GET /mall/products           商品分页（关键词 / 类目 / 品牌 / 排序）（公开只读）
 *   GET /mall/products/:id      商品详情 + 同三级类目推荐（公开只读）
 *   GET /mall/img/:file         商品图（Worker 无文件系统，统一 404，见端点注释）
 *   GET /mall/sync/status       最近一次同步批次 + 批次总数（公开只读）
 *   GET /deployments/overview   全量汇总（权限点 deployments:read，匿名 401）
 *   GET /deployments            部署项清单，支持 q / layer / status / verdict / platform_id 过滤（同上）
 *   GET /deployments/:id        单项详情（同上）
 *
 * 边界：本文件只实现只读；不提供任何 mall 写接口或后台写接口。
 * 注意：/deployments/overview 必须注册在 /deployments/:id 之前，否则会被详情路由当作 id 吞掉。
 */

import { Hono } from 'hono'; // 轻量路由
import type { Context } from 'hono'; // 路由上下文类型
import { AppError } from '@mim/core-domain'; // 统一业务异常：未命中资源回 404 信封
import { // 部署汇总注册表：纯数据 + 纯函数，前后端共用同一份口径
  DEPLOYMENT_CI_JOBS, // CI 作业清单（5 个，含 1 个门禁作业）
  DEPLOYMENT_EXCLUDED, // 候选池 / 已排除项，明确不计入部署项
  DEPLOYMENT_ITEMS, // 规范部署项（单一事实源，运行时实计数）
  DEPLOYMENT_LAYER_CODES, // 层级字典
  DEPLOYMENT_PLATFORMS, // 平台目录
  DEPLOYMENT_SEVERITY_CODES, // 严重度字典
  DEPLOYMENT_STATUS_CODES, // 部署状态字典
  DEPLOYMENT_VERDICT_CODES, // 部署结果字典
  deploymentRegistry, // 注册表元信息（schema / 取证时间 / 覆盖口径）
  deploymentSummary, // 与前端共用的汇总统计函数
  findDeploymentItem, // 按规范 id 查询部署项
  listDeploymentItems, // 按条件过滤部署项
} from '@mim/core-domain';
import { many, one } from '../db.js'; // D1 异步数据访问助手
import { requirePermission } from '../middleware.js'; // 运维数据门禁：部署项清单仅后台可读
import type { AppEnv } from '../types.js'; // 上下文类型

export const catalogRouter = new Hono<AppEnv>();

/** 只放行 SHA1 + 图片扩展名，杜绝路径穿越（与 Node 版同一正则） */
const IMAGE_FILE_RE = /^[a-f0-9]{40}\.(jpg|png|gif|webp)$/;

/** 把 SQLite 里的 JSON 文本安全转成对象；脏数据回落默认值 */
function parseJson(text: unknown, fallback: unknown) {
  try {
    return typeof text === 'string' && text ? JSON.parse(text) : fallback; // 正常解析
  } catch {
    return fallback; // 脏数据回落
  }
}

/** 商品行 → 对外结构（snake_case，前端零转换；字段与 Node 版 mapProduct 逐字段一致） */
function mapProduct(row: Record<string, unknown>) {
  return {
    id: row.id,
    source: row.source,
    source_key: row.source_key,
    source_id: row.source_id,
    source_url: row.source_url,
    item_no: row.item_no,
    title: row.title,
    subtitle: row.subtitle,
    brand: row.brand,
    c1_id: row.c1_id,
    c2_id: row.c2_id,
    c3_id: row.c3_id,
    category_path: parseJson(row.category_path, []),
    specs: parseJson(row.specs, {}),
    attributes: parseJson(row.attributes, {}),
    promotions: parseJson(row.promotions, []),
    price_li: row.price_li,
    price_cents: row.price_fen,
    discount_pct: row.discount_pct,
    sale_price_li: row.sale_price_li,
    tejia_discount_pct: row.tejia_discount_pct,
    price_source: row.price_source,
    price_captured_at: row.price_captured_at,
    stock: row.stock,
    stock_source: row.stock_source,
    source_inv_status: row.source_inv_status,
    source_on_sale: row.source_on_sale,
    listed: row.listed,
    source_status: row.source_status,
    unit: row.unit,
    pack_qty: row.pack_qty,
    description: row.description,
    images: parseJson(row.images, []),
    cover_url: row.cover_url,
    spec_image_url: row.spec_image_url,
    synced_at: row.synced_at,
    updated_at: row.updated_at,
  };
}

/** 从查询串取字符串参数：非字符串一律回落空串，避免数组型参数污染过滤条件 */
function queryString(c: Context<AppEnv>, key: string): string {
  const value = c.req.query(key); // Hono 查询参数
  return typeof value === 'string' ? value.trim() : ''; // 只接受 string，其余按未提供处理
}

// ---------- 商城目录：公开只读 ----------

/** 概览：总数 / 一级类目覆盖 / 图片可用性 / 最近批次 */
catalogRouter.get('/mall/overview', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const totalRow = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM catalog_products WHERE source = 'egluosi'"); // 商品总数
  const listedRow = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM catalog_products WHERE source = 'egluosi' AND listed = 1"); // 可售数
  const categories = await many<{ id: string; code: string; name: string; level: number; product_count: number }>(
    db,
    `SELECT c.id, c.code, c.name, c.level,
            (SELECT COUNT(*) FROM catalog_products p
              WHERE p.source = 'egluosi' AND p.listed = 1 AND p.c1_id = c.id) AS product_count
       FROM catalog_categories c
      WHERE c.level = 1 AND c.is_active = 1
      ORDER BY c.sort_no`,
  ); // 一级类目（商品数实时计算，不依赖缓存回填）
  const counts = await many<{ level: number; n: number }>(
    db,
    'SELECT level, COUNT(*) AS n FROM catalog_categories WHERE is_active = 1 GROUP BY level',
  ); // 层级计数
  const run = await one<{ run_id: string; started_at: string; finished_at: string | null; status: string; phase: string | null; stats: string }>(
    db,
    `SELECT run_id, started_at, finished_at, status, phase, stats FROM catalog_sync_runs
      ORDER BY (stats LIKE '%"repair":true%') ASC, started_at DESC LIMIT 1`,
  ); // 最近批次
  return c.json({
    products: { total: totalRow?.n ?? 0, listed: listedRow?.n ?? 0 },
    categories: {
      l1: categories.map((item) => ({ id: item.id, code: item.code, name: item.name, products: item.product_count })),
      levels: Object.fromEntries(counts.map((item) => [item.level, item.n])),
    },
    // 运行时差异：Node 版从本地磁盘目录读 `dir` 与 `existsSync`；Worker 无文件系统、无持久化本地目录，
    // 该概念在此不成立，故 dir 回落 null、available 恒 false；后续接入 R2 / 对象存储后在此回读桶可用性。
    images: { dir: null, available: false },
    sync: run ? { ...run, stats: parseJson(run.stats, {}) } : null,
  });
});

/** 类目树：默认三级全量；level 可选 1/2/3 */
catalogRouter.get('/mall/categories', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const level = Number(c.req.query('level')) || 0; // 0 表示全量
  const rows = await many<Record<string, unknown>>(
    db,
    `SELECT c.id, c.level, c.code, c.name, c.parent_id, c.path_names, c.sort_no,
            (SELECT COUNT(*) FROM catalog_products p
              WHERE p.source = 'egluosi' AND p.listed = 1
                AND (p.c1_id = c.id OR p.c2_id = c.id OR p.c3_id = c.id)) AS product_count
       FROM catalog_categories c
      WHERE c.is_active = 1 ${level ? 'AND c.level = ?' : ''}
      ORDER BY c.level, c.sort_no`,
    level ? [level] : [],
  ); // 查询（商品数实时计算）
  return c.json({
    categories: rows.map((r) => ({
      id: r.id,
      level: r.level,
      code: r.code,
      name: r.name,
      parent_id: r.parent_id,
      path_names: parseJson(r.path_names, []),
      sort_no: r.sort_no,
      product_count: r.product_count,
    })),
  });
});

/** 商品分页：关键词 / 类目 / 品牌 / 排序，默认按更新时间倒序 */
catalogRouter.get('/mall/products', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const q = queryString(c, 'q'); // 关键词
  const c1 = queryString(c, 'c1'); // 一级 id 或 code
  const c2 = queryString(c, 'c2'); // 二级
  const c3 = queryString(c, 'c3'); // 三级
  const brand = queryString(c, 'brand'); // 品牌
  const sort = queryString(c, 'sort') || 'default'; // 排序
  const page = Math.max(1, Number(c.req.query('page')) || 1); // 页码
  const pageSize = Math.min(60, Math.max(1, Number(c.req.query('page_size')) || 20)); // 每页上限 60
  const where: string[] = ["source = 'egluosi'", 'listed = 1', "status = 'active'"]; // 固定条件
  const params: unknown[] = []; // 绑定参数
  const col = (value: string) => (value.startsWith('egluosi-L') ? 'id' : 'code'); // 兼容 id 与 code
  if (c1) { where.push(`c1_id IN (SELECT id FROM catalog_categories WHERE ${col(c1)} = ?)`); params.push(c1); } // 一级
  if (c2) { where.push(`c2_id IN (SELECT id FROM catalog_categories WHERE ${col(c2)} = ?)`); params.push(c2); } // 二级
  if (c3) { where.push(`c3_id IN (SELECT id FROM catalog_categories WHERE ${col(c3)} = ?)`); params.push(c3); } // 三级
  if (brand) { where.push('brand = ?'); params.push(brand); } // 品牌
  if (q) { where.push('(title LIKE ? OR source_id LIKE ? OR brand LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); } // 关键词
  const order =
    sort === 'price_asc' ? 'price_fen ASC, id ASC' : // 价格从低到高
    sort === 'price_desc' ? 'price_fen DESC, id ASC' : // 价格从高到低
    sort === 'newest' ? 'synced_at DESC, id ASC' : // 最新同步在前
    'listed DESC, price_fen DESC, id ASC'; // 排序白名单
  const whereSql = `WHERE ${where.join(' AND ')}`; // WHERE 片段
  const totalRow = await one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM catalog_products ${whereSql}`, params); // 总数
  const rows = await many<Record<string, unknown>>(
    db,
    `SELECT * FROM catalog_products ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  ); // 当前页
  return c.json({ total: totalRow?.n ?? 0, page, page_size: pageSize, items: rows.map(mapProduct) });
});

/** 商品详情：按本地 id 或源站编码查；附同三级类目推荐 */
catalogRouter.get('/mall/products/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const key = c.req.param('id'); // 路径参数（Hono 恒为 string）
  const row = await one<Record<string, unknown>>(
    db,
    "SELECT * FROM catalog_products WHERE (id = ? OR source_id = ?) AND source = 'egluosi'",
    [key, key],
  ); // 单件
  if (!row) throw new AppError('NOT_FOUND', '商品不存在'); // 未命中
  const related = await many<Record<string, unknown>>(
    db,
    "SELECT id, title, price_fen, cover_url, brand, category_path FROM catalog_products WHERE c3_id = ? AND id <> ? AND listed = 1 AND status = 'active' ORDER BY price_fen ASC LIMIT 8",
    [row.c3_id, row.id],
  ); // 同类推荐
  return c.json({
    product: mapProduct(row),
    related: related.map((r) => ({
      id: r.id,
      title: r.title,
      price_cents: r.price_fen,
      cover_url: r.cover_url,
      brand: r.brand,
      category_path: parseJson(r.category_path, []),
    })),
  });
});

/**
 * 商品图：Node 版从本地磁盘读图并按内容寻址文件名强缓存；
 * Worker / Pages Functions 运行时没有文件系统、也不持久化本地落盘目录，无法 `sendFile`，
 * 因此本端点在 CF 版统一返回 404 `NOT_FOUND`（非法文件名同样 404，行为与 Node 版一致）。
 * 后续接入 R2 / 对象存储后，在此改为按文件名回读对象并回写强缓存头。
 */
catalogRouter.get('/mall/img/:file', (c) => {
  const file = c.req.param('file'); // 文件名
  if (!IMAGE_FILE_RE.test(file)) throw new AppError('NOT_FOUND', '图片不存在'); // 非法文件名直接 404
  throw new AppError('NOT_FOUND', '图片不存在'); // 运行时无本地磁盘：合法文件名同样 404，待对象存储接入
});

/** 同步状态：最近批次 + 批次总数 */
catalogRouter.get('/mall/sync/status', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const run = await one<Record<string, unknown>>(
    db,
    `SELECT run_id, started_at, finished_at, status, phase, stats, error FROM catalog_sync_runs
      ORDER BY (stats LIKE '%"repair":true%') ASC, started_at DESC LIMIT 1`,
  ); // 最近批次
  const runsRow = await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM catalog_sync_runs WHERE source = 'egluosi'"); // 批次数
  return c.json({ runs: runsRow?.n ?? 0, latest: run ? { ...run, stats: parseJson(run.stats, {}) } : null });
});

// ---------- 部署汇总：后台权限点 deployments:read（匿名 401） ----------

// 覆盖 overview / 清单 / 详情三个端点；引导令牌（x-admin-token）视同全权限，否则要求 JWT 且权限集合覆盖
catalogRouter.use('/deployments/*', requirePermission('deployments:read'));

/** GET /deployments/overview — 统一字段的分布统计 + 覆盖口径 + 字典（须先于 /deployments/:id 注册） */
catalogRouter.get('/deployments/overview', (c) => {
  return c.json({
    ...deploymentSummary(), // schema / captured_at / head / total / by_status / by_verdict / by_layer / by_platform / by_severity 等
    scope: deploymentRegistry.scope, // 覆盖范围说明
    sources: deploymentRegistry.sources, // 取证来源清单
    status_codes: DEPLOYMENT_STATUS_CODES, // 状态字典，供前端渲染徽标文案
    verdict_codes: DEPLOYMENT_VERDICT_CODES, // 结果字典，区分 PASS / DEGRADED / FAIL / NOT_TESTED / EMPTY
    severity_codes: DEPLOYMENT_SEVERITY_CODES, // 严重度字典，对应 🔴 / 🟡 / 🟢
    layer_codes: DEPLOYMENT_LAYER_CODES, // 层级字典，production 为唯一权威终点
    platforms: DEPLOYMENT_PLATFORMS, // 平台目录，含 in_matrix 标记
    ci_job_list: DEPLOYMENT_CI_JOBS, // CI 作业明细（数字 ci_jobs 由汇总函数给出，避免同名字段覆盖）
    excluded_items: DEPLOYMENT_EXCLUDED, // 候选池 / 排除项明细（数字 excluded 由汇总函数给出）
    field_spec: deploymentRegistry.field_spec, // 统一字段说明，便于核对命名口径
  });
});

/** GET /deployments — 全量规范部署项，支持 q / layer / status / verdict / platform_id 过滤 */
catalogRouter.get('/deployments', (c) => {
  const filter = { // 逐项读取查询参数，空串等价于不过滤
    q: queryString(c, 'q'), // 关键词：id / 名称 / 别名 / 仓库标识 / 入口
    layer: queryString(c, 'layer'), // 层级：production / distribution / source
    status: queryString(c, 'status'), // 部署状态：OK / BROKEN / UNVERIFIED / MANUAL
    verdict: queryString(c, 'verdict'), // 结果：PASS / DEGRADED / FAIL / NOT_TESTED / EMPTY
    platform_id: queryString(c, 'platform_id'), // 平台编码，例如 github-pages
  }; // 过滤条件结束
  const rows = listDeploymentItems(filter); // 复用共享包过滤，保证前后端口径完全一致
  return c.json({
    schema: deploymentRegistry.schema, // 契约版本
    captured_at: deploymentRegistry.capturedAt, // 取证时间
    filters: filter, // 回显本次生效的过滤条件，便于核对
    total: rows.length, // 过滤后条数
    registry_total: DEPLOYMENT_ITEMS.length, // 注册表总条数，便于区分「过滤结果」与「空数据」
    items: rows, // 部署项数组（含 result 为 null 的空数据项）
    status_codes: DEPLOYMENT_STATUS_CODES, // 状态字典
    verdict_codes: DEPLOYMENT_VERDICT_CODES, // 结果字典
    severity_codes: DEPLOYMENT_SEVERITY_CODES, // 严重度字典，供异常说明分级展示
  });
});

/** GET /deployments/:id — 单项完整视图（含异常说明与缺失信息清单） */
catalogRouter.get('/deployments/:id', (c) => {
  const id = c.req.param('id'); // 严格取路径参数；Hono 参数恒为 string
  const item = findDeploymentItem(id); // 按规范 id 查询
  if (!item) throw new AppError('NOT_FOUND', `未找到部署项：${id}`, { id }); // 未登记 id 回 404 并回显
  return c.json({
    schema: deploymentRegistry.schema, // 契约版本
    item, // 完整部署项（统一字段，result 可能为 null）
    related: DEPLOYMENT_ITEMS // 同平台的其它部署项，便于核对「同类项不遗漏 / 不重复」
      .filter((other) => other.platform_id === item.platform_id && other.id !== item.id) // 同平台且排除自身
      .map((other) => ({ id: other.id, name: other.name, layer: other.layer })), // 只回显三项，避免响应体过大
    status_codes: DEPLOYMENT_STATUS_CODES, // 状态字典
    verdict_codes: DEPLOYMENT_VERDICT_CODES, // 结果字典
    severity_codes: DEPLOYMENT_SEVERITY_CODES, // 严重度字典
  });
});
