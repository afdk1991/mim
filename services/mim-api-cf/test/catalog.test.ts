/** 契约测试：商城目录只读 + 部署汇总门禁（CF 版 Hono + D1 替身） */

import { describe, expect, it } from 'vitest'; // 测试框架
import { DEPLOYMENT_ITEMS } from '@mim/core-domain'; // 共享注册表，作为清单断言基准
import { call, createSqlite } from './support.js'; // 测试支撑：内存库 + 请求简写

const ADMIN_TOKEN = 'test-admin-token'; // 部署汇总后台引导令牌（与 Node 版测试同一口径）
const ADMIN_HEADERS = { 'x-admin-token': ADMIN_TOKEN }; // 管理员请求头

/** 最小商城夹具：1 个一级类目 + 1 个三级类目；2 个在售活跃商品 + 1 个下架商品 */
function seed(db: ReturnType<typeof createSqlite>) {
  // 插入一级类目：五金工具，类目编码 100，挂 2 个商品。
  db.prepare(
    // 类目表写入：来源 egluosi，path_names 为层级名 JSON 数组。
    `INSERT INTO catalog_categories
       (id, source, level, code, name, parent_id, path_names, sort_no, product_count, is_active, first_seen_at, synced_at)
     VALUES (?, 'egluosi', 1, '100', '五金工具', NULL, '["五金工具"]', 1, 2, 1, '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')`,
  ).run('egluosi-L-100'); // 一级类目
  // 插入三级类目：螺栓，挂在一级类目之下。
  db.prepare(
    // 三级类目表写入：parent_id 指向一级类目主键。
    `INSERT INTO catalog_categories
       (id, source, level, code, name, parent_id, path_names, sort_no, product_count, is_active, first_seen_at, synced_at)
     VALUES (?, 'egluosi', 3, '200', '螺栓', 'egluosi-L-100', '["五金工具","螺栓"]', 1, 2, 1, '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')`,
  ).run('egluosi-L-100-200'); // 三级类目
  // 预编译商品插入模板，三个商品复用同一语句减少重复编译。
  const product = db.prepare(
    // 商品表写入：价格、库存、上下架状态分列，JSON 字段以文本占位。
    `INSERT INTO catalog_products
       (id, source, source_key, source_id, source_url, item_no, title, subtitle, brand,
        c1_id, c2_id, c3_id, category_path, specs, attributes, promotions,
        price_li, price_fen, discount_pct, sale_price_li, tejia_discount_pct, price_source, price_captured_at,
        stock, stock_source, source_inv_status, source_on_sale, listed, source_status, status,
        unit, pack_qty, description, images, cover_url, spec_image_url, synced_at, created_at, updated_at)
     VALUES (?, 'egluosi', ?, ?, ?, ?, ?, '', ?,
        'egluosi-L-100', NULL, 'egluosi-L-100-200', '["五金工具","螺栓"]', '{}', '{}', '[]',
        NULL, ?, NULL, NULL, NULL, 'anonymous', NULL,
        100, 'assumed-box10', NULL, 1, ?, 'active', ?,
        '支', NULL, '', '[]', NULL, NULL, '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')`,
  ); // 商品插入模板
  product.run('eg-p1', 'sku:p1', 'P-001', 'https://example.com/p1', 'P-001', '不锈钢螺栓 M8', 'A牌', 1900, 1, 'active'); // 在售活跃
  product.run('eg-p3', 'sku:p3', 'P-003', 'https://example.com/p3', 'P-003', '不锈钢螺母 M8', 'A牌', 1200, 1, 'active'); // 在售活跃（同类推荐）
  product.run('eg-p2', 'sku:p2', 'P-002', 'https://example.com/p2', 'P-002', '下架商品', 'B牌', 500, 0, 'off'); // 下架，不进列表
}

describe('商城目录概览', () => {
  // 概览接口返回商品总数、一级类目覆盖、层级计数、图片块与最近批次的形状。
  it('GET /mall/overview 返回总数 / 一级类目覆盖 / 层级计数 / 图片块 / 最近批次形状', async () => {
    const db = createSqlite(); // 内存库
    seed(db); // 夹具
    const res = await call(db, '/api/v1/mall/overview'); // 匿名拉取概览
    expect(res.status).toBe(200); // 公开只读
    expect(res.body.products.total).toBe(3); // 全部货源商品（含下架）
    expect(res.body.products.listed).toBe(2); // 本地可售数
    expect(res.body.categories.l1).toHaveLength(1); // 一个一级类目
    expect(res.body.categories.l1[0]).toMatchObject({ id: 'egluosi-L-100', code: '100', name: '五金工具', products: 2 }); // 一级类目字段
    expect(res.body.categories.levels).toMatchObject({ 1: 1, 3: 1 }); // 层级计数
    expect(res.body.images.dir).toBeNull(); // Worker 无本地磁盘目录：dir 回落 null
    expect(res.body.images.available).toBe(false); // 本地目录可用性恒 false，待对象存储接入
    expect(res.body.sync).toBeNull(); // 无同步批次
  });
});

describe('商城商品分页与过滤', () => {
  // 商品列表默认只回在售活跃商品，字段投影与 Node 版保持一致。
  it('GET /mall/products 默认只回在售活跃商品，字段形状与 Node 版一致', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const res = await call(db, '/api/v1/mall/products'); // 匿名拉取商品列表
    expect(res.status).toBe(200); // 公开列表 200。
    expect(res.body.total).toBe(2); // 排除下架商品
    expect(res.body.page).toBe(1); // 默认页码
    expect(res.body.page_size).toBe(20); // 默认每页
    expect(res.body.items).toHaveLength(2); // 两条在售商品。
    const item = res.body.items[0]; // 字段级断言
    expect(item).toHaveProperty('id'); // 主键字段存在。
    expect(item).toHaveProperty('source_key'); // 来源键存在。
    expect(item).toHaveProperty('source_id'); // 来源主键存在。
    expect(item).toHaveProperty('title'); // 标题存在。
    expect(item).toHaveProperty('brand'); // 品牌存在。
    expect(item).toHaveProperty('price_cents'); // 分单位价格（price_fen 对外名）
    expect(item).toHaveProperty('category_path'); // 分类路径存在。
    expect(item.category_path).toEqual(['五金工具', '螺栓']); // JSON 字段已解析为数组
    expect(item.images).toEqual([]); // JSON 字段已解析为数组
  });

  // 关键词与品牌过滤生效，分页页码/页大小按边界夹取。
  it('关键词与品牌过滤生效，分页参数夹取正确', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const byKeyword = await call(db, '/api/v1/mall/products?q=' + encodeURIComponent('螺母')); // 关键词
    expect(byKeyword.body.total).toBe(1); // 关键词命中 1 条。
    expect(byKeyword.body.items[0].title).toBe('不锈钢螺母 M8'); // 命中商品标题正确。
    const byBrand = await call(db, '/api/v1/mall/products?brand=A牌'); // 品牌
    expect(byBrand.body.total).toBe(2); // A 牌两条在售商品。
    const paged = await call(db, '/api/v1/mall/products?page_size=1&page=1'); // 第一页
    expect(paged.body.total).toBe(2); // 总数仍为 2。
    expect(paged.body.items).toHaveLength(1); // 每页一条。
    const second = await call(db, '/api/v1/mall/products?page_size=1&page=2'); // 第二页
    expect(second.body.items).toHaveLength(1); // 第二页另一条。
  });
});

describe('商城商品详情与图片端点', () => {
  // 商品详情返回本体 + 同三级类目下的其他在售推荐。
  it('GET /mall/products/:id 返回商品详情 + 同三级类目推荐', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const res = await call(db, '/api/v1/mall/products/eg-p1'); // 请求存在的商品
    expect(res.status).toBe(200); // 详情返回 200。
    expect(res.body.product.id).toBe('eg-p1'); // 本体主键一致。
    expect(res.body.product.price_cents).toBe(1900); // 分单位价格正确。
    expect(res.body.product.category_path).toEqual(['五金工具', '螺栓']); // 分类路径解析正确。
    expect(res.body.related).toHaveLength(1); // 同类另一在售商品
    expect(res.body.related[0]).toMatchObject({ id: 'eg-p3', title: '不锈钢螺母 M8', brand: 'A牌' }); // 推荐条目正确。
    expect(res.body.related[0]).toHaveProperty('price_cents'); // 推荐项带分单位价格。
    expect(res.body.related[0]).toHaveProperty('cover_url'); // 推荐项带封面字段。
    expect(res.body.related[0]).toHaveProperty('category_path'); // 推荐项带分类路径。
  });

  // 未登记的商品主键走 404 NOT_FOUND 兜底信封。
  it('GET /mall/products/:id 未命中返回 404 NOT_FOUND 信封', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const res = await call(db, '/api/v1/mall/products/eg-not-exist'); // 请求不存在商品
    expect(res.status).toBe(404); // 未命中 404。
    expect(res.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });

  // Worker 无文件系统，图片端点无论非法穿越还是合法文件名形状都 404。
  it('GET /mall/img/:file 非法文件名与合法文件名均 404（Worker 无文件系统）', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const illegal = await call(db, '/api/v1/mall/img/..%2Fetc%2Fpasswd'); // 路径穿越形态
    expect(illegal.status).toBe(404); // 穿越形态 404。
    expect(illegal.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
    const legalShape = await call(db, '/api/v1/mall/img/0000000000000000000000000000000000000000.jpg'); // SHA1 形态但未落盘
    expect(legalShape.status).toBe(404); // 合法形状也未落盘 404。
    expect(legalShape.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });

  // 同步状态接口返回批次数与最近批次，空库时 latest 为 null。
  it('GET /mall/sync/status 返回批次数与最近批次（空库为 null）', async () => {
    const db = createSqlite(); // 独立内存库
    seed(db); // 灌入夹具
    const res = await call(db, '/api/v1/mall/sync/status'); // 拉取同步状态
    expect(res.status).toBe(200); // 状态接口 200。
    expect(res.body.runs).toBe(0); // 无同步批次记录。
    expect(res.body.latest).toBeNull(); // 最近批次为空。
  });
});

describe('部署汇总门禁与响应口径', () => {
  // 部署汇总属后台只读接口，匿名访问一律 401。
  it('匿名访问 /deployments 一律 401 AUTH_UNAUTHORIZED', async () => {
    const db = createSqlite(); // 独立内存库
    const anonymous = await call(db, '/api/v1/deployments'); // 匿名拉取汇总
    expect(anonymous.status).toBe(401); // 匿名 401。
    expect(anonymous.body.code).toBe('AUTH_UNAUTHORIZED'); // 错误码未登录。
  });

  // 带引导令牌可读汇总，清单条目与共享注册表零漂移，字段不缺失。
  it('带 x-admin-token 引导令牌可读 /deployments，清单字段与共享注册表零漂移', async () => {
    const db = createSqlite(); // 独立内存库
    // 携带管理员请求头并把令牌写入环境绑定，发起汇总请求。
    const res = await call(db, '/api/v1/deployments', { headers: ADMIN_HEADERS }, { MIM_ADMIN_TOKEN: ADMIN_TOKEN });
    expect(res.status).toBe(200); // 带令牌访问 200。
    expect(res.body.schema).toBe('mim.deployment-registry.v1'); // 契约版本
    expect(res.body.captured_at).toBeTruthy(); // 取证时间
    expect(res.body.filters).toMatchObject({ q: '', layer: '', status: '', verdict: '', platform_id: '' }); // 过滤条件回显
    expect(res.body.total).toBe(DEPLOYMENT_ITEMS.length); // 全量条目
    expect(res.body.registry_total).toBe(DEPLOYMENT_ITEMS.length); // 注册表总条数
    expect(res.body.items).toHaveLength(DEPLOYMENT_ITEMS.length); // 条目数与注册表一致。
    expect(res.body.status_codes).toBeTruthy(); // 状态字典
    expect(res.body.verdict_codes).toBeTruthy(); // 结果字典
    expect(res.body.severity_codes).toBeTruthy(); // 严重度字典
    const fields = ['id', 'name', 'aliases', 'platform_id', 'platform', 'layer', 'kind', 'repository', 'entry_url', 'delivery', 'status', 'result', 'anomalies', 'missing_fields', 'sources']; // 统一字段清单
    // 逐条核对每个部署项都带齐统一字段。
    for (const item of res.body.items) {
      for (const field of fields) expect(item).toHaveProperty(field); // 字段不得缺失
    }
  });

  // 过滤无命中时 total=0，但 registry_total 仍反映注册表全量，两者口径分离。
  it('过滤条件回显：无命中时 total=0 但 registry_total 仍为全量', async () => {
    const db = createSqlite(); // 独立内存库
    // 用不存在的关键词过滤，携带管理员令牌。
    const res = await call(db, '/api/v1/deployments?q=not-exist-keyword-xyz', { headers: ADMIN_HEADERS }, { MIM_ADMIN_TOKEN: ADMIN_TOKEN });
    expect(res.status).toBe(200); // 请求仍 200。
    expect(res.body.total).toBe(0); // 过滤结果为空
    expect(res.body.registry_total).toBe(DEPLOYMENT_ITEMS.length); // 注册表非空
    expect(res.body.filters.q).toBe('not-exist-keyword-xyz'); // 回显
  });

  // 概览与详情子路由同样受 deployments:read 门禁保护：匿名 401、带令牌 200。
  it('匿名 401、带令牌 200：/deployments/overview 与 /deployments/:id 同样受 deployments:read 门禁', async () => {
    const db = createSqlite(); // 独立内存库
    // 匿名访问概览应被门禁拦下。
    const anonymousOverview = await call(db, '/api/v1/deployments/overview');
    expect(anonymousOverview.status).toBe(401); // 匿名概览 401。
    // 带令牌访问概览，核对各类分布字典与字段说明。
    const overview = await call(db, '/api/v1/deployments/overview', { headers: ADMIN_HEADERS }, { MIM_ADMIN_TOKEN: ADMIN_TOKEN });
    expect(overview.status).toBe(200); // 带令牌概览 200。
    expect(overview.body.total).toBe(DEPLOYMENT_ITEMS.length); // 条目全量。
    expect(overview.body.by_status).toBeTruthy(); // 状态分布
    expect(overview.body.by_verdict).toBeTruthy(); // 结果分布
    expect(overview.body.by_layer).toBeTruthy(); // 层级分布
    expect(overview.body.by_platform).toBeTruthy(); // 平台分布
    expect(overview.body.by_severity).toBeTruthy(); // 严重度分布
    expect(overview.body.field_spec).toBeTruthy(); // 统一字段说明
    expect(overview.body.ci_job_list).toHaveLength(overview.body.ci_jobs); // 作业明细与数字口径分离
    expect(overview.body.excluded_items).toHaveLength(overview.body.excluded); // 排除明细与数字口径分离
    // 匿名访问单个部署项详情应 401。
    const anonymousDetail = await call(db, '/api/v1/deployments/server.tcloud');
    expect(anonymousDetail.status).toBe(401); // 匿名详情 401。
    // 带令牌访问详情，核对本体与 related 数组。
    const detail = await call(db, '/api/v1/deployments/server.tcloud', { headers: ADMIN_HEADERS }, { MIM_ADMIN_TOKEN: ADMIN_TOKEN });
    expect(detail.status).toBe(200); // 带令牌详情 200。
    expect(detail.body.item.id).toBe('server.tcloud'); // 详情主键一致。
    expect(Array.isArray(detail.body.related)).toBe(true); // related 为数组。
    // 未登记的部署项 id，带令牌也按 404 处理。
    const missing = await call(db, '/api/v1/deployments/not-a-deployment', { headers: ADMIN_HEADERS }, { MIM_ADMIN_TOKEN: ADMIN_TOKEN });
    expect(missing.status).toBe(404); // 未登记 id 回 404
    expect(missing.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });
});
