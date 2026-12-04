/**
 * 社区域公开只读接口（Cloudflare 版）。
 *
 * 由 Node 版 `routes/community.ts`、`routes/circles.ts`、`routes/assets.ts` 中的匿名 GET 接口移植：
 *   - 配置读：/community/home-setting、/community/boards/:slug/tabs、/community/recommend-weights
 *   - 板块 / 帖子：/community/overview、/community/boards、/community/boards/:slug、
 *     /community/threads、/community/threads/:id（付费墙口径与 Node 版逐字段一致）
 *   - 作者 / 搜索 / 热榜：/community/authors/:id、/community/search、/community/trending
 *   - 图库：/community/gallery/items、/community/gallery/collections
 *   - 圈子：/circles、/circles/:slug、/circles/:slug/members、/circles/:slug/posts、/circles/:slug/notices
 *   - 付费资产：/assets、/assets/:code
 *   - 公开目录：/vip/plans、/shop/products
 *
 * 本阶段只做匿名只读；写接口、后台接口、下载接口与 /assets/mine/list 属后续阶段，未实现。
 * 与 Node 版的运行期差异：D1 只有异步 API，所有查询均 await；无存储适配器，对象键媒体在未配置
 * 存储时回落空串（等价 Node 版未配置 storage 的回落口径）；浏览去重账本 / 浏览量自增 / 推荐分回写
 * 等写路径不在只读阶段迁移。
 */

import { Hono } from 'hono'; // 轻量路由
import type { Context } from 'hono'; // 上下文类型
import { AppError } from '@mim/core-domain'; // 统一业务异常：NOT_FOUND / VALIDATION_FAILED / FORBIDDEN
import { many, one, type Db } from '../db.js'; // D1 异步查询助手
import type { AppEnv } from '../types.js'; // 上下文类型
import {
  ALGORITHM_WEIGHTS_KEY, // 算法参数在 site_settings 中的键
  DEFAULT_ALGORITHM_WEIGHTS, // 算法参数内置默认值
  bm25Rank, // 自研 BM25 相关性排序
  blendScore, // 综合分：相关性衰减 + 对数互动项
  jaccard, // 词项集合 Jaccard 相似度（MMR 多样性用）
  mergeAlgorithmWeights, // 算法参数深合并与区间夹取
  mmrRerank, // MMR 多样性重排
  rankByHeat, // 自研热度排序
  tokenSet, // 词项集合（去重）
  type AlgorithmWeightSource, // 参数来源：env / settings / default
} from '../algorithms.js'; // 纯函数算法层（与 Node algorithms/* 同口径）

export const communityRouter = new Hono<AppEnv>();

// ===== 一、共享小工具（口径照抄 Node 版 community.ts / recommend.ts / tabs.ts） =====

/** 当前 UTC 时间（ISO-8601），与 Node 版 now() 同一口径 */
const now = (): string => new Date().toISOString();

/** 把 Worker Bindings 归一化成纯字符串环境记录，供配置纯函数读取 */
function envRecord(c: Context<AppEnv>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}; // 结果容器
  for (const [key, value] of Object.entries(c.env)) out[key] = value === undefined ? undefined : String(value); // 非字符串归一为字符串
  return out; // 返回环境记录
}

/** 解析公开列表的 limit 查询参数：夹在 [1, max] 之间，非法值回落 fallback（对齐 Node 版 parseLimit） */
function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(raw ?? '', 10); // 空串 / 非数字均得 NaN
  if (!Number.isFinite(parsed)) return fallback; // 非法输入回落默认值
  return Math.min(Math.max(parsed, 1), max); // 下限 1、上限 max
}

/** 解析分页 offset 查询参数：0 起算，非法 / 负值回落 0（对齐 Node 版 parseOffset） */
function parseOffset(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10); // 空串 / 非数字均得 NaN
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0; // 负数与 NaN 均回落首页
}

/** 判断一个媒体引用是否对象键：站内路径 / 带协议地址之外的都按对象键处理。 */
function isObjectRef(value: string | null | undefined): value is string {
  if (!value) return false; // 空值不是对象键
  return !value.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(value); // 排除站内路径与 http(s)/data: 等协议地址
}

/**
 * 把对象键引用换成短时签名地址；非对象键（站内 / 外链）原样返回。
 * CF 侧无存储适配器：对象键在未配置存储时回落空串，等价 Node 版 `deps.storage` 缺失时的口径。
 */
function signObjectRef(value: string | null): string {
  if (!value) return ''; // 空值直接返回空串
  if (!isObjectRef(value)) return value; // 非对象键无需签名
  return ''; // 未配置存储：不暴露内部键
}

/** 读取 site_settings 中的 JSON 对象；脏数据 / 非对象回落空对象。 */
async function readSettingsJson(db: Db, key: string): Promise<Record<string, unknown>> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM site_settings WHERE key = ?', [key]); // 取单行
  if (!row?.value) return {}; // 无配置行
  try {
    const parsed: unknown = JSON.parse(row.value); // 解析 JSON
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; // 只接受普通对象
  } catch {
    return {}; // 脏 JSON 回落空对象
  }
}

/** 数字字段兜底：非有限数回落默认值。 */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback; // 字符串不隐式转换
}

/** 当前有效 VIP 等级；0 表示非会员。匿名传空串自然回落 0。 */
async function vipLevel(db: Db, userId: string): Promise<number> {
  const row = await one<{ level: number }>(
    db,
    "SELECT level FROM vip_memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY level DESC LIMIT 1",
    [userId, now()],
  ); // 取最高等级的有效会员
  return row?.level ?? 0; // 无有效会员回落 0
}

/** 当前用户等级：与 growth 路由同一口径（积分 / 订单），用于板块发帖门槛；匿名回落 1。 */
async function levelOfUser(db: Db, userId: string): Promise<number> {
  if (!userId) return 1; // 匿名不查钱包 / 订单
  const pointsRow = await one<{ points: number }>(db, 'SELECT points FROM wallets WHERE user_id = ?', [userId]); // 积分
  const points = pointsRow?.points ?? 0; // 钱包行缺失按 0
  const ordersRow = await one<{ count: number }>(db, 'SELECT COUNT(*) AS count FROM shop_orders WHERE user_id = ?', [userId]); // 订单数
  const orders = ordersRow?.count ?? 0; // 订单行缺失按 0
  return Math.min(10, 1 + Math.floor(points / 300) + Math.floor(orders / 3)); // 封顶 10 级
}

/** 当前用户是否有权查看某帖：免费 / 作者本人 / 已购 / VIP。 */
async function hasThreadAccess(db: Db, userId: string, threadId: string, priceCents: number): Promise<boolean> {
  if (priceCents <= 0) return true; // 免费帖直接放行
  if (await one(db, 'SELECT 1 AS ok FROM community_threads WHERE id = ? AND author_id = ?', [threadId, userId])) return true; // 作者本人无需购买
  if ((await vipLevel(db, userId)) > 0) return true; // VIP 放行
  return !!(await one(db, 'SELECT 1 AS ok FROM community_purchases WHERE user_id = ? AND thread_id = ?', [userId, threadId])); // 已购记录
}

/** 板块访问：付费门槛 + followers 可见性；版主 / 创建者不受关注限制。 */
async function hasBoardAccess(
  db: Db,
  userId: string,
  boardId: string,
  boardPriceCents?: number,
): Promise<boolean> {
  const board = await one<{
    price_cents: number; // 板块定价
    visibility: string; // 可见性
    created_by: string | null; // 创建者
    moderator_id: string | null; // 版主
  }>(db, 'SELECT id, price_cents, visibility, created_by, moderator_id FROM community_boards WHERE id = ?', [boardId]); // 取板块准入事实
  if (!board) return false; // 板块不存在
  const price = boardPriceCents ?? board.price_cents; // 调用方可显式覆盖定价
  if (price > 0 && (await vipLevel(db, userId)) === 0) {
    const joined = await one(db, 'SELECT 1 AS ok FROM community_board_memberships WHERE board_id = ? AND user_id = ?', [boardId, userId]); // 付费板块需已加入
    if (!joined) return false; // 未加入且非 VIP：拦截
  }
  if (board.visibility === 'followers' && board.created_by !== userId && board.moderator_id !== userId) {
    const followed = await one(db, 'SELECT 1 AS ok FROM community_board_follows WHERE board_id = ? AND user_id = ?', [boardId, userId]); // 关注可见板块需已关注
    if (!followed) return false; // 未关注：拦截
  }
  return true; // 准入通过
}

/** 图库媒体可见性：与帖子详情 / 附件严格同一口径（付费帖只认单帖解锁，免费帖才回落到板块准入）。 */
function mediaAccess(
  row: {
    price_cents: number; // 单帖价格
    purchased: number; // 是否已购
    author_id: string | null; // 作者
    board_price_cents: number; // 板块价格
    board_joined: number; // 是否已加入板块
    board_visibility: string; // 板块可见性
    board_followed: number; // 是否已关注板块
  },
  userId: string, // 当前用户；匿名传空串
  level: number, // 当前 VIP 等级
): boolean {
  const threadPaidUnlocked = row.price_cents > 0 && (row.purchased > 0 || level > 0 || row.author_id === userId); // 单帖已购 / VIP / 作者本人
  const boardUnlocked = // 板块准入：付费板块需已加入或 VIP；followers 板块需已关注
    !(row.board_price_cents > 0 && row.board_joined === 0 && level === 0) && // 付费板块门槛
    !(row.board_visibility === 'followers' && row.board_followed === 0); // 关注可见板块门槛
  return row.price_cents > 0 ? threadPaidUnlocked : boardUnlocked; // 收费单帖不得因板块开放而放行
}

/** 批量回读一批帖子挂载的标签：按 thread_id 分组，避免逐帖 N+1 查询。 */
async function tagsForThreadIds(db: Db, threadIds: string[]): Promise<Map<string, Array<{ slug: string; name: string }>>> {
  const map = new Map<string, Array<{ slug: string; name: string }>>(); // 主键 → 标签数组
  if (threadIds.length === 0) return map; // 空集合不发起 SQL
  const placeholders = threadIds.map(() => '?').join(', '); // 占位符与入参一一绑定
  const rows = await many<{ thread_id: string; slug: string; name: string }>(
    db,
    `SELECT tt.thread_id AS thread_id, tg.slug, tg.name
       FROM community_thread_tags tt
       JOIN community_tags tg ON tg.id = tt.tag_id
      WHERE tt.thread_id IN (${placeholders})
      ORDER BY tg.name ASC`,
    threadIds,
  ); // 关系表连标签字典批量读取
  for (const row of rows) {
    const list = map.get(row.thread_id) ?? []; // 取既有数组，首帖时新建
    list.push({ slug: row.slug, name: row.name }); // 追加标签
    map.set(row.thread_id, list); // 回写分组
  }
  return map; // 返回分组结果
}

/** 把 LIKE 关键词转成可安全嵌入正则的字面量，用于搜索高亮片段。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // 转义正则元字符
}

/** 从正文中截取命中关键词的一段摘要，用 <mark> 标出命中词；未命中时回落标题 / 摘要。 */
function buildSnippet(text: string, keyword: string, radius = 40): string {
  const plain = text.replace(/\s+/g, ' ').trim(); // 压平空白，避免摘要里出现大段换行
  if (!plain) return ''; // 空正文直接返回
  const lower = plain.toLowerCase(); // 统一小写做不区分大小写匹配
  const at = lower.indexOf(keyword.toLowerCase()); // 命中位置
  const start = at < 0 ? 0 : Math.max(0, at - radius); // 命中点前留一段上下文
  const slice = plain.slice(start, start + radius * 2 + keyword.length); // 截取片段
  const html = slice.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char] as string)); // 先转义，再插高亮标签
  if (!keyword) return html; // 无关键词时只返回转义文本
  return html.replace(new RegExp(escapeRegExp(keyword), 'gi'), (hit) => `<mark>${hit}</mark>`); // 高亮命中词
}

/** 图库时间区间边界：支持 YYYY-MM-DD 与完整 ISO；纯日期按当天首 / 末毫秒补全。 */
function galleryDateBound(raw: unknown, edge: 'start' | 'end'): string {
  const value = typeof raw === 'string' ? raw.trim() : ''; // 非字符串与空值一律视为未筛选
  if (!value) return ''; // 未传即不参与 where
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z`; // 纯日期按 UTC 整天覆盖
  }
  const parsed = new Date(value); // 完整时间串按 ISO 解析
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString(); // 非法值忽略，避免整段筛选失效
}

// ===== 二、站点级配置读（home-setting / tabs / recommend-weights） =====

/** 内置缺省 Tab 清单；新板块未做过任何定制时整体返回这一套。 */
const DEFAULT_TABS = [
  { key: 'latest', label: '最新', sort_by: 'latest', visible: true, sort_order: 1 },
  { key: 'hot', label: '热门', sort_by: 'hot', visible: true, sort_order: 2 },
  { key: 'recommend', label: '推荐', sort_by: 'recommend', visible: true, sort_order: 3 },
  { key: 'rating', label: '评分', sort_by: 'rating', visible: true, sort_order: 4 },
  { key: 'favorites', label: '收藏', sort_by: 'favorites', visible: true, sort_order: 5 },
] as const;

/** 排序口径白名单：与帖子列表端点支持的 sort 参数一一对应。 */
const SORT_BY_KEYS = new Set(['latest', 'hot', 'views', 'replies', 'favorites', 'rating', 'recommend']);

/** 读取当前首页指向；缺省回落 portal（既有默认商城门户）。 */
async function readHomeSetting(db: Db): Promise<'community' | 'portal'> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM site_settings WHERE key = ?', ['home']); // 配置键 home
  if (!row?.value) return 'portal'; // 无配置回落门户
  try {
    const parsed = JSON.parse(row.value) as { view?: unknown }; // 解析 { view }
    return parsed.view === 'community' ? 'community' : 'portal'; // 落库 view=store 对外映射为 portal
  } catch {
    return 'portal'; // 脏 JSON 回落门户
  }
}

/** 读取板块 Tab 配置：缺省清单打底，持久化覆盖项按 key 合并。 */
async function loadBoardTabs(db: Db, boardId: string) {
  const persisted = await many<{ tab_key: string; label: string; sort_order: number; visible: number; sort_by: string }>(
    db,
    'SELECT tab_key, label, sort_order, visible, sort_by FROM community_board_tab_configs WHERE board_id = ?',
    [boardId],
  ); // 持久化覆盖项
  const overrides = new Map(persisted.map((row) => [row.tab_key, row])); // 按 key 建索引
  const tabs = DEFAULT_TABS.map((def) => {
    const saved = overrides.get(def.key); // 取该 Tab 的覆盖项
    if (!saved) return { ...def }; // 无覆盖回落缺省
    return {
      key: def.key, // Tab 标识
      label: saved.label || def.label, // 展示名
      sort_by: SORT_BY_KEYS.has(saved.sort_by) ? saved.sort_by : def.sort_by, // 排序口径白名单校验
      visible: saved.visible === 1, // 0/1 归一布尔
      sort_order: saved.sort_order, // 展示顺序
    };
  });
  return tabs.sort((a, b) => a.sort_order - b.sort_order); // 按顺序升序
}

/** 推荐指数内置默认权重：收藏与评分权重高于浏览，冷启动期新帖也能凭互动进入推荐位。 */
const DEFAULT_WEIGHTS = { views: 1, replies: 3, favorites: 5, rating: 4, halfLifeDays: 7 };

/** 解析生效推荐权重；优先级：环境变量 JSON > site_settings 持久化 > 内置默认值。 */
async function loadRecommendWeights(c: Context<AppEnv>, db: Db) {
  const persisted = await readSettingsJson(db, 'community_recommend_weights'); // 持久化层
  const fromEnv: Record<string, unknown> = {}; // 环境层
  const rawEnv = envRecord(c).MIM_COMMUNITY_RECOMMEND_WEIGHTS?.trim(); // 环境变量 JSON 串
  if (rawEnv) {
    try {
      const parsed: unknown = JSON.parse(rawEnv); // 解析环境覆盖
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) Object.assign(fromEnv, parsed); // 只接受普通对象
    } catch {
      /* 环境变量 JSON 脏数据：静默回落持久化配置 */
    }
  }
  return {
    views: num(fromEnv.views ?? persisted.views, DEFAULT_WEIGHTS.views), // 浏览权重
    replies: num(fromEnv.replies ?? persisted.replies, DEFAULT_WEIGHTS.replies), // 回复权重
    favorites: num(fromEnv.favorites ?? persisted.favorites, DEFAULT_WEIGHTS.favorites), // 收藏权重
    rating: num(fromEnv.rating ?? persisted.rating, DEFAULT_WEIGHTS.rating), // 评分权重
    halfLifeDays: Math.max(0.5, num(fromEnv.halfLifeDays ?? persisted.halfLifeDays, DEFAULT_WEIGHTS.halfLifeDays)), // 半衰期下限 0.5 天
  };
}

/** 读取生效算法参数与来源；合并顺序：默认 → 持久化 → 环境变量，后者覆盖前者。 */
async function loadAlgorithmWeights(c: Context<AppEnv>, db: Db): Promise<{ weights: typeof DEFAULT_ALGORITHM_WEIGHTS; source: AlgorithmWeightSource }> {
  const row = await one<{ value: string }>(db, 'SELECT value FROM site_settings WHERE key = ?', [ALGORITHM_WEIGHTS_KEY]); // 持久化层
  let settings: unknown = null; // 持久化 JSON
  if (row?.value) {
    try { settings = JSON.parse(row.value); } catch { settings = null; } // 脏 JSON 视为未配置
  }
  let fromEnv: unknown = null; // 环境层 JSON
  const rawEnv = envRecord(c).MIM_ALGORITHM_WEIGHTS; // 环境变量覆盖
  if (rawEnv) {
    try { fromEnv = JSON.parse(rawEnv); } catch { fromEnv = null; } // 脏 JSON 视为未配置
  }
  let weights = mergeAlgorithmWeights(DEFAULT_ALGORITHM_WEIGHTS, settings); // 默认 + 持久化
  let source: AlgorithmWeightSource = settings ? 'settings' : 'default'; // 记录来源
  if (fromEnv) { weights = mergeAlgorithmWeights(weights, fromEnv); source = 'env'; } // 环境变量优先
  return { weights, source }; // 返回参数与来源
}

// ===== 三、配置读端点 =====

/** 首页指向：community 论坛 / portal 门户。 */
communityRouter.get('/community/home-setting', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  return c.json({ home: await readHomeSetting(db) }); // 输出当前首页指向
});

/** 板块 Tab 栏目配置读取：缺省清单 + 板块持久化覆盖，公开供板块页渲染。 */
communityRouter.get('/community/boards/:slug/tabs', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const slug = String(c.req.param('slug') ?? '').trim(); // 板块别名
  const board = await one<{ id: string; status: string }>(db, 'SELECT id, status FROM community_boards WHERE slug = ?', [slug]); // 取板块
  if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 未命中 404
  return c.json({ tabs: await loadBoardTabs(db, board.id) }); // 输出 Tab 清单
});

/** 推荐指数权重读取：公开当前生效权重（环境变量覆盖不在此回显，仅回显持久化 / 默认值）。 */
communityRouter.get('/community/recommend-weights', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const weights = await loadRecommendWeights(c, db); // 生效权重
  return c.json({ weights, defaults: DEFAULT_WEIGHTS }); // 权重与内置默认值并列回显
});

// ===== 四、板块总览与列表 / 详情 =====

/** 社区总览：板块卡片 + 全站统计 + 当前用户钱包 / VIP / 等级快照。 */
communityRouter.get('/community/overview', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读：无会话时用空串，个人化字段自然回落为 0
  const boards = await many<Record<string, unknown>>(
    db,
    `SELECT b.slug, b.name, b.description, b.icon, b.sort_order, b.price_cents,
            b.visibility, b.post_min_level, b.status,
            (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
            (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
            CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
       FROM community_boards b
      WHERE b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?
      ORDER BY b.sort_order ASC`,
    [userId, userId, userId, userId, userId, userId],
  ); // 板块卡片带个人化准入事实
  const stats = await one<{ threads: number; views: number; likes: number }>(
    db,
    `SELECT COUNT(*) AS threads, COALESCE(SUM(views), 0) AS views, COALESCE(SUM(likes), 0) AS likes FROM community_threads WHERE status = 'published'`,
  ); // 全站已发布帖统计
  const walletRow = userId
    ? await one<{ user_id: string; balance_cents: number; points: number }>(db, 'SELECT user_id, balance_cents, points FROM wallets WHERE user_id = ?', [userId])
    : null; // 匿名不建钱包行，返回只读零值快照
  const wallet = walletRow ?? { user_id: userId, balance_cents: 0, points: 0 }; // 钱包缺失按零值快照
  const level = await vipLevel(db, userId); // 当前 VIP 等级
  const vip = await one<{ plan_id: string; level: number; expires_at: string }>(
    db,
    "SELECT plan_id, level, expires_at FROM vip_memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY level DESC LIMIT 1",
    [userId, now()],
  ); // 当前有效会员快照
  return c.json({ boards, stats, wallet, vip_level: level, vip: vip ?? null, user_level: await levelOfUser(db, userId) }); // 总览响应
});

/** 板块列表：匿名仅看到上架板块，joined / followed / is_moderator 回落 0。 */
communityRouter.get('/community/boards', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读：无会话时个人化字段回落为 0
  const boards = await many<Record<string, unknown>>(
    db,
    `SELECT b.slug, b.name, b.description, b.icon, b.price_cents,
            b.visibility, b.post_min_level, b.status,
            (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
            (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
            CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
       FROM community_boards b
      WHERE b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?
      ORDER BY b.sort_order ASC`,
    [userId, userId, userId, userId, userId, userId],
  ); // 板块卡片
  return c.json({ boards }); // 输出列表
});

/** 板块详情：匿名只读；不存在或未上线返回 404。 */
communityRouter.get('/community/boards/:slug', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const slug = String(c.req.param('slug') ?? '').trim(); // 板块别名，去首尾空白
  const userId = c.get('user')?.id ?? ''; // 匿名可读：无会话时个人化字段回落为空用户
  const board = await one<Record<string, unknown> & { status: string; created_by: string | null; moderator_id: string | null }>(
    db,
    `SELECT b.id, b.slug, b.name, b.description, b.icon, b.sort_order, b.price_cents,
            b.visibility, b.post_min_level, b.status, b.created_by, b.moderator_id,
            (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count,
            (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS joined,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS followed,
            CASE WHEN b.moderator_id = ? OR b.created_by = ? THEN 1 ELSE 0 END AS is_moderator
       FROM community_boards b
      WHERE b.slug = ?`,
    [userId, userId, userId, userId, slug],
  ); // 按 slug 取板块元信息与准入事实
  if (!board || (board.status !== 'active' && board.created_by !== userId && board.moderator_id !== userId)) {
    throw new AppError('NOT_FOUND', '板块不存在'); // 待审核 / 被驳回板块对普通访客不可见
  }
  return c.json({ board }); // 输出板块元信息
});

// ===== 五、帖子列表与详情（付费墙） =====

/** 帖子列表：板块 / 形态 / 排序 / 关键词 / 标签 / 分页。 */
communityRouter.get('/community/threads', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读：无会话时个人化过滤回落为空用户
  const q = typeof c.req.query('q') === 'string' ? (c.req.query('q') as string).trim() : ''; // 关键词
  const board = typeof c.req.query('board') === 'string' && c.req.query('board') !== 'all' ? (c.req.query('board') as string) : ''; // 板块 slug
  const kind = typeof c.req.query('kind') === 'string' && c.req.query('kind') !== 'all' ? (c.req.query('kind') as string) : ''; // 二级类型过滤
  const tag = typeof c.req.query('tag') === 'string' && c.req.query('tag') !== 'all' ? (c.req.query('tag') as string).trim() : ''; // 标签 slug
  const sort = ['hot', 'views', 'replies', 'favorites', 'rating', 'recommend'].includes(String(c.req.query('sort')))
    ? String(c.req.query('sort'))
    : 'latest'; // 排序口径白名单，默认最新
  const limit = Math.min(Math.max(parseInt(String(c.req.query('limit') ?? '24'), 10) || 24, 1), 60); // 单页上限 60
  const offset = Math.max(parseInt(String(c.req.query('offset') ?? '0'), 10) || 0, 0); // 分页偏移：0 起算
  const where: string[] = ["t.status = 'published'", "(b.status = 'active' OR b.created_by = ? OR b.moderator_id = ?)"]; // 基础条件
  const args: unknown[] = [userId, userId]; // 与 where 同步的参数
  if (board) { where.push('b.slug = ?'); args.push(board); } // 板块过滤
  if (kind) { where.push('t.kind = ?'); args.push(kind); } // 形态过滤
  if (tag) {
    where.push('t.id IN (SELECT tt.thread_id FROM community_thread_tags tt JOIN community_tags tg ON tg.id = tt.tag_id WHERE tg.slug = ?)'); // 标签走关系表子查询
    args.push(tag);
  }
  if (q) {
    where.push('(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ?)'); // 标题 / 摘要 / 正文三处命中
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const order = // 各排序口径对应的 ORDER BY 片段
    sort === 'hot' ? 't.likes DESC, t.views DESC, t.last_activity_at DESC'
    : sort === 'views' ? 't.views DESC, t.last_activity_at DESC'
    : sort === 'replies' ? 't.reply_count DESC, t.last_activity_at DESC'
    : sort === 'favorites' ? 'favorite_count DESC, t.last_activity_at DESC'
    : sort === 'rating' ? 'rating_avg DESC, rating_count DESC, t.last_activity_at DESC'
    : sort === 'recommend' ? 't.recommend_score DESC, t.last_activity_at DESC'
    : 't.last_activity_at DESC'; // 默认最新
  const totalRow = await one<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE ${where.join(' AND ')}`,
    args,
  ); // 真分页总数：与列表同 WHERE 同参数
  const rows = await many<Record<string, unknown> & {
    id: string; cover_url: string | null; price_cents: number; purchased: number;
    board_price_cents: number; board_joined: number; board_visibility: string; board_followed: number; author_id: string | null;
  }>(
    db,
    `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count,
            t.pinned, t.locked AS reply_locked,
            t.recommend_score,
            t.created_at, t.last_activity_at, t.author_id, b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents,
            b.visibility AS board_visibility, b.post_min_level AS board_post_min_level,
            u.display_name AS author_name,
            (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
            (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id AND f.user_id = ?) AS favorited,
            (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id) AS favorite_count,
            (SELECT ROUND(AVG(r.rating), 2) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_avg,
            (SELECT COUNT(*) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_count,
            (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS board_joined,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed
       FROM community_threads t
       JOIN community_boards b ON b.id = t.board_id
       LEFT JOIN users u ON u.id = t.author_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.pinned DESC, ${order}
      LIMIT ? OFFSET ?`,
    [userId, userId, userId, userId, ...args, limit, offset],
  ); // 列表投影带个人化准入事实
  const level = await vipLevel(db, userId); // VIP 等级用于付费墙判定
  const items = await Promise.all(rows.map(async (row) => {
    const boardOpen = // 与详情 hasBoardAccess 同口径：付费板块需已加入或 VIP；followers 板块需已关注
      !(row.board_price_cents > 0 && row.board_joined === 0 && level === 0) &&
      !(row.board_visibility === 'followers' && row.board_followed === 0);
    const threadOpen = row.price_cents > 0 && (row.purchased > 0 || level > 0 || row.author_id === userId); // 单帖已购 / VIP / 作者本人
    const locked = !boardOpen && !threadOpen; // 与详情 unlocked 严格同源
    const cover = locked ? '' : signObjectRef(row.cover_url); // 锁帖不签发封面，避免对象键封面绕过付费墙
    return { ...row, cover_url: cover, locked }; // 封面换成短时地址后下发
  }));
  const rowIds = rows.map((row) => row.id); // 原始行主键列表：与 items 顺序一一对应
  const tagMap = await tagsForThreadIds(db, rowIds); // 批量回带标签，避免逐帖 N+1
  const itemsWithTags = items.map((entry, index) => ({ ...entry, tags: tagMap.get(rowIds[index]) ?? [] })); // 每帖附 tags 数组
  return c.json({ items: itemsWithTags, total: totalRow?.n ?? 0, offset, limit, sort, vip_level: level }); // 分页结构 + 排序口径 + VIP 等级
});

/** 帖子详情：未解锁时隐藏正文、回复、媒体与附件。 */
communityRouter.get('/community/threads/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读：无会话时购买 / 收藏 / 点赞等个人化字段回落为 false
  const id = c.req.param('id'); // 帖子主键
  const thread = await one<Record<string, unknown> & {
    price_cents: number; purchased: number; board_id: string; board_price_cents: number; body: string;
    favorited: number; board_followed: number; board_created_by: string | null; board_moderator_id: string | null;
    board_status: string; author_id: string | null; accepted_post_id: string | null; kind: string; cover_url: string | null;
  }>(
    db,
    `SELECT t.*, b.slug AS board_slug, b.id AS board_id, b.name AS board_name, b.price_cents AS board_price_cents,
            b.visibility AS board_visibility, b.status AS board_status, b.created_by AS board_created_by, b.moderator_id AS board_moderator_id,
            u.display_name AS author_name,
            (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
            (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id AND f.user_id = ?) AS favorited,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed,
            (SELECT ROUND(AVG(r.rating), 2) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_avg,
            (SELECT COUNT(*) FROM community_ratings r WHERE r.thread_id = t.id) AS rating_count,
            (SELECT rating FROM community_ratings r WHERE r.thread_id = t.id AND r.user_id = ?) AS my_rating
       FROM community_threads t JOIN community_boards b ON b.id = t.board_id LEFT JOIN users u ON u.id = t.author_id
      WHERE t.id = ? AND t.status = 'published'`,
    [userId, userId, userId, userId, id],
  ); // 帖子连板块 / 作者与个人化准入事实
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 不存在 / 未发布 404
  if (thread.board_status !== 'active' && thread.board_created_by !== userId && thread.board_moderator_id !== userId && thread.author_id !== userId) {
    throw new AppError('NOT_FOUND', '帖子不存在'); // 待审核 / 被驳回板块的帖子对普通访客不可见
  }
  // 只读阶段不写浏览去重账本 / 浏览量自增 / 推荐分回写；直接回读库内 views / recommend_score（与列表 / 总览同源）。
  const boardUnlocked = await hasBoardAccess(db, userId, thread.board_id, thread.board_price_cents); // 板块准入
  const threadPaidUnlocked = thread.price_cents > 0 && (await hasThreadAccess(db, userId, id, thread.price_cents)); // 单帖已购 / 作者 / VIP
  const unlocked = boardUnlocked || threadPaidUnlocked; // 板块会员准入 + 单帖已购两条解锁路径
  const liked = !!(await one(db, 'SELECT 1 AS ok FROM community_thread_likes WHERE thread_id = ? AND user_id = ?', [id, userId])); // 我是否点赞
  const mediaVisible = thread.price_cents > 0 ? threadPaidUnlocked : boardUnlocked; // 媒体可见：收费单帖只认单帖解锁
  const mediaRows = await many<{
    id: string; kind: string; url: string; poster_url: string | null; storage_key: string | null; poster_key: string | null;
    mime: string; size_bytes: number; duration_seconds: number; width: number; height: number; sort_order: number;
  }>(
    db,
    'SELECT id, kind, url, poster_url, storage_key, poster_key, mime, size_bytes, duration_seconds, width, height, sort_order FROM community_thread_media WHERE thread_id = ? ORDER BY sort_order ASC',
    [id],
  ); // 帖内媒体
  const media = mediaVisible
    ? await Promise.all(mediaRows.map(async (item) => ({
        id: item.id, // 媒体主键
        kind: item.kind, // 图片 / 视频
        url: item.storage_key ? signObjectRef(item.storage_key) : item.url, // 对象键媒体签发地址
        poster_url: item.poster_key ? signObjectRef(item.poster_key) : (item.poster_url ?? ''), // 封面同理
        mime: item.mime, // MIME
        size_bytes: item.size_bytes, // 体积
        duration_seconds: item.duration_seconds, // 视频时长
        width: item.width, // 宽度
        height: item.height, // 高度
        sort_order: item.sort_order, // 排序
      })))
    : []; // 锁帖不下发任何媒体地址
  const coverUrl = mediaVisible ? signObjectRef(thread.cover_url) : ''; // 封面同样按可见性签发
  const options = await many<{ id: string; label: string; votes: number; mine: number }>(
    db,
    `SELECT o.id, o.label,
            (SELECT COUNT(*) FROM community_poll_votes v WHERE v.option_id = o.id) AS votes,
            (SELECT COUNT(*) FROM community_poll_votes v WHERE v.option_id = o.id AND v.user_id = ?) AS mine
       FROM community_poll_options o WHERE o.thread_id = ? ORDER BY o.sort_order ASC`,
    [userId, id],
  ); // 投票选项与我的票
  const myVote = await one<{ option_id: string }>(db, 'SELECT option_id FROM community_poll_votes WHERE thread_id = ? AND user_id = ?', [id, userId]); // 我的投票
  const postLimit = Math.min(Math.max(parseInt(String(c.req.query('post_limit') ?? '50'), 10) || 50, 1), 200); // 回复分页：单页上限 200
  const postOffset = Math.max(parseInt(String(c.req.query('post_offset') ?? '0'), 10) || 0, 0); // 回复分页偏移
  const postsTotal = unlocked
    ? (await one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM community_posts WHERE thread_id = ? AND deleted_at IS NULL', [id]))?.n ?? 0
    : 0; // 锁帖不外泄回复数
  const posts = unlocked
    ? await many<Record<string, unknown>>(
        db,
        `SELECT p.id, p.content, p.parent_id, p.author_id, p.created_at, u.display_name AS author_name, u.member_no AS author_member_no
           FROM community_posts p LEFT JOIN users u ON u.id = p.author_id
          WHERE p.thread_id = ? AND p.deleted_at IS NULL ORDER BY p.created_at ASC LIMIT ? OFFSET ?`,
        [id, postLimit, postOffset],
      )
    : []; // 锁帖不返回回复楼
  const attachments = unlocked
    ? await many<Record<string, unknown>>(db, 'SELECT id, name, mime, size_bytes, sort_order FROM community_thread_attachments WHERE thread_id = ? ORDER BY sort_order ASC', [id])
    : []; // 附件位：仅解锁后下发元数据
  const episodes = unlocked && thread.kind === 'series'
    ? await many<Record<string, unknown>>(db, 'SELECT id, title, media_url, poster_url, sort_order FROM community_series_episodes WHERE thread_id = ? ORDER BY sort_order ASC', [id])
    : []; // 连载分集：仅系列帖且解锁后返回
  const acceptedPost = unlocked && thread.accepted_post_id
    ? await one<Record<string, unknown>>(
        db,
        'SELECT p.id, p.content, p.created_at, u.display_name AS author_name FROM community_posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ?',
        [thread.accepted_post_id],
      )
    : null; // 问答采纳回复
  const detailTags = (await tagsForThreadIds(db, [id])).get(id) ?? []; // 该帖标签：公开只读，与付费墙无关
  const canModerate = userId === thread.board_moderator_id || userId === thread.board_created_by || userId === thread.author_id; // 创建者 / 版主 / 作者可管理
  return c.json({
    thread: {
      ...thread, // 在上一步结果上继续处理
      views: thread.views, // 浏览量：回读数据库（只读阶段不做首访自增）
      recommend_score: thread.recommend_score, // 推荐指数：与浏览量同源
      body: unlocked ? thread.body : '', // 未解锁正文清空
      locked: !unlocked, // 付费锁标记
      board_locked: !boardUnlocked, // 板块准入锁
      cover_url: coverUrl, // 封面按可见性签发
      media, // 媒体严格付费墙口径
      attachments, // 附件位
      episodes, // 连载分集
      accepted_post: acceptedPost, // 采纳回复
      can_moderate: canModerate, // 可管理标记
      can_edit: userId !== '' && userId === thread.author_id, // 作者可编辑自己的帖子
      reply_locked: !!thread.locked, // 锁定后只读（与付费锁 locked 区分）
      poll: unlocked && options.length > 0
        ? { options, total: options.reduce((sum, option) => sum + option.votes, 0), my_option: myVote?.option_id ?? null }
        : null, // 投票：仅解锁且有选项时下发
      tags: detailTags, // 标签 chips
    },
    posts, // 回复楼
    posts_total: postsTotal, // 回复总数
    post_limit: postLimit, // 当前页大小
    post_offset: postOffset, // 当前页偏移
    liked, // 我是否点赞
    unlocked, // 是否解锁
    favorited: !!thread.favorited, // 我是否收藏
  });
});

// ===== 六、作者卡 / 搜索 / 热榜 =====

/** 作者主页公开数据：兼容内部主键与对外 Mim ID 两种入口。 */
communityRouter.get('/community/authors/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const identifier = String(c.req.param('id') ?? '').trim(); // 内部主键或 Mim ID
  if (!identifier) throw new AppError('NOT_FOUND', '作者不存在'); // 空标识直接 404
  const author = await one<Record<string, unknown> & {
    id: string; display_name: string; member_no: string | null; status: string; created_at: string;
    level: number; post_count: number; total_likes: number;
  }>(
    db,
    `SELECT u.id, u.display_name, u.member_no, u.status, u.created_at,
            COALESCE(g.level, 1) AS level,
            (SELECT COUNT(*) FROM community_threads t WHERE t.author_id = u.id AND t.status = 'published') AS post_count,
            COALESCE((SELECT SUM(t.likes) FROM community_threads t WHERE t.author_id = u.id AND t.status = 'published'), 0) AS total_likes
       FROM users u
       LEFT JOIN user_growth g ON g.user_id = u.id
      WHERE u.id = ? OR u.member_no = ?`,
    [identifier, identifier],
  ); // 用户档案连成长档案，聚合发帖数与累计获赞
  if (!author || author.status !== 'active') throw new AppError('NOT_FOUND', '作者不存在'); // 不存在 / 已注销 404
  const badges = await many<{ code: string; name: string; icon: string }>(
    db,
    `SELECT b.code, b.name, b.icon
       FROM user_badges ub
       JOIN growth_badges b ON b.code = ub.badge_code
      WHERE ub.user_id = ?
      ORDER BY ub.awarded_at ASC`,
    [author.id],
  ); // 已授予徽章清单
  return c.json({
    author: {
      id: author.id, // 内部主键（深链接用）
      display_name: author.display_name, // 昵称
      member_no: author.member_no, // 对外 Mim ID
      level: author.level, // 当前等级
      post_count: author.post_count, // 已发布主题数
      total_likes: author.total_likes, // 累计获赞
      badge_count: badges.length, // 已获徽章数
      joined_at: author.created_at, // 加入时间
    },
    badges, // 徽章名列表
  });
});

/**
 * 社区搜索：默认自研 BM25 相关性 + 时效衰减排序；sort=latest 回到按最后活跃时间旧口径；
 * diversify=1 追加 MMR 多样性重排。相关性排序在候选窗口内进行，total 仍是全量命中数。
 */
communityRouter.get('/community/search', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const q = String(c.req.query('q') ?? '').trim(); // 关键词
  if (!q) throw new AppError('VALIDATION_FAILED', '请输入搜索关键词'); // 空关键词 400
  const board = String(c.req.query('board') ?? '').trim(); // 板块过滤
  const limit = Math.min(Math.max(parseInt(String(c.req.query('limit') ?? '20'), 10) || 20, 1), 50); // 单页上限 50
  const offset = Math.max(parseInt(String(c.req.query('offset') ?? '0'), 10) || 0, 0); // 分页偏移
  const sort = String(c.req.query('sort') ?? '') === 'latest' ? 'latest' : 'relevance'; // 默认相关性，保留 latest 逃生口
  const diversify = String(c.req.query('diversify') ?? '') === '1'; // 多样性开关
  const loaded = await loadAlgorithmWeights(c, db); // 生效算法参数与来源
  const cfg = loaded.weights; // 简写
  const candidateLimit = cfg.window.search; // 候选窗口：后台可调
  const where = ["t.status = 'published'", '(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ?)']; // 基础条件：三处任一命中
  const args: string[] = [`%${q}%`, `%${q}%`, `%${q}%`]; // 参数与占位符一一对应
  if (board) { where.push('b.slug = ?'); args.push(board); } // 板块过滤
  const totalRow = await one<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE ${where.join(' AND ')}`,
    args,
  ); // 全量命中总数
  const selectSql =
    `SELECT t.id, t.title, t.summary, t.body, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count, t.created_at,
            b.slug AS board_slug, b.name AS board_name
       FROM community_threads t JOIN community_boards b ON b.id = t.board_id
      WHERE ${where.join(' AND ')}`; // 公共查询主体
  interface SearchRow {
    id: string; title: string; summary: string; body: string; kind: string; cover_url: string | null;
    price_cents: number; views: number; likes: number; reply_count: number; created_at: string;
    board_slug: string; board_name: string;
  }
  let pageRows: SearchRow[] = []; // 当前页最终命中的行
  let relevanceOf = new Map<string, number>(); // 相关性得分表，供响应回显
  if (sort === 'latest') {
    pageRows = await many<SearchRow>(db, `${selectSql} ORDER BY t.last_activity_at DESC LIMIT ? OFFSET ?`, [...args, limit, offset]); // 旧口径：严格按时间分页
  } else {
    const candidates = await many<SearchRow>(db, `${selectSql} ORDER BY t.last_activity_at DESC LIMIT ?`, [...args, candidateLimit]); // 候选窗口
    const hits = bm25Rank(
      q,
      candidates.map((row) => ({ id: row.id, fields: [{ text: row.title, weight: cfg.bm25.title }, { text: row.summary ?? '', weight: cfg.bm25.summary }, { text: row.body ?? '', weight: cfg.bm25.body }] })),
      { k1: cfg.bm25.k1, b: cfg.bm25.b },
    ); // 自研 BM25：字段权重与参数取自配置
    relevanceOf = new Map(hits.map((hit) => [hit.id, hit.score])); // 主键 → 相关性分
    const nowMs = Date.now(); // 统一时间基准
    const scored = candidates.map((row) => {
      const relevance = relevanceOf.get(row.id) ?? 0; // 取相关性分
      const created = Date.parse(row.created_at); // 解析发布时间
      const ageDays = Number.isFinite(created) ? Math.max(0, (nowMs - created) / 86_400_000) : 0; // 距今天数
      return { row, relevance, score: blendScore({ relevance, ageDays, likes: row.likes, replies: row.reply_count }, { halfLifeDays: cfg.rank.halfLifeDays, engagementWeight: cfg.rank.engagementWeight }) }; // 相关性 + 时效 + 互动微调
    });
    scored.sort((left, right) => right.score - left.score || right.row.created_at.localeCompare(left.row.created_at)); // 综合分降序，同分新帖优先
    const ordered = diversify
      ? mmrRerank(scored, { relevance: (item) => item.score, similarity: (left, right) => (left.row.board_slug === right.row.board_slug ? 0.9 : jaccard(tokenSet(left.row.title), tokenSet(right.row.title))), lambda: 0.7 }) // 同板块视为高度相似
      : scored; // 未开启多样性则用综合分序
    pageRows = ordered.slice(offset, offset + limit).map((item) => item.row); // 内存切页
  }
  const items = pageRows.map((row) => ({
    id: row.id, // 主键
    title: row.title, // 标题
    kind: row.kind, // 类型
    cover_url: row.cover_url, // 封面
    price_cents: row.price_cents, // 定价（列表锁标）
    views: row.views, // 浏览数
    likes: row.likes, // 点赞数
    reply_count: row.reply_count, // 回复数
    board_slug: row.board_slug, // 板块
    board_name: row.board_name, // 板块名
    snippet: buildSnippet(row.body || row.summary || row.title, q), // 命中片段：正文优先
    locked: row.price_cents > 0, // 付费帖在搜索结果里也标锁
    relevance: relevanceOf.get(row.id) ?? 0, // 相关性分回显
  }));
  const boardHits = await many<{ slug: string; name: string; description: string; icon: string; thread_count: number }>(
    db,
    `SELECT b.slug, b.name, b.description, b.icon,
            (SELECT COUNT(*) FROM community_threads t WHERE t.board_id = b.id AND t.status = 'published') AS thread_count
       FROM community_boards b
      WHERE b.status = 'active' AND (b.name LIKE ? OR b.description LIKE ?)
      ORDER BY b.sort_order ASC LIMIT ?`,
    [`%${q}%`, `%${q}%`, Math.min(limit, 20)],
  ); // 板块分组
  const tagHits = await many<{ slug: string; name: string; thread_count: number }>(
    db,
    `SELECT tg.slug, tg.name, COUNT(tt.thread_id) AS thread_count
       FROM community_tags tg
       LEFT JOIN community_thread_tags tt ON tt.tag_id = tg.id
      WHERE tg.status = 'active' AND tg.name LIKE ?
      GROUP BY tg.id
      ORDER BY thread_count DESC, tg.name ASC
      LIMIT ?`,
    [`%${q}%`, Math.min(limit, 20)],
  ); // 标签分组
  return c.json({
    items, // 帖子命中
    total: totalRow?.n ?? 0, // 帖子命中总数
    offset, // 分页偏移
    limit, // 页长
    q, // 生效关键词
    sort, // 排序口径
    diversify, // 多样性开关回显
    candidate_limit: candidateLimit, // 候选窗口
    weights_source: loaded.source, // 参数来源
    boards: boardHits, // 板块分组
    tags: tagHits, // 标签分组
    counts: { threads: totalRow?.n ?? 0, boards: boardHits.length, tags: tagHits.length }, // 分组总数
  });
});

/** 社区热榜：自研热度算法（互动加权 / 年龄重力衰减），窗口与权重均可后台配置。 */
communityRouter.get('/community/trending', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const limit = Math.min(Math.max(parseInt(String(c.req.query('limit') ?? '10'), 10) || 10, 1), 50); // 单次上限 50
  const board = String(c.req.query('board') ?? '').trim(); // 可选板块过滤
  const loaded = await loadAlgorithmWeights(c, db); // 生效算法参数与来源
  const cfg = loaded.weights; // 简写
  const windowSize = cfg.window.trending; // 热榜候选窗口
  const where = ["t.status = 'published'"]; // 只看已发布
  const args: string[] = []; // 占位参数
  if (board) { where.push('b.slug = ?'); args.push(board); } // 板块过滤
  const trendingUserId = c.get('user')?.id ?? ''; // 匿名可读
  const trendingLevel = await vipLevel(db, trendingUserId); // 与列表 / 详情同源的 VIP 等级
  const rows = await many<{
    id: string; title: string; summary: string; kind: string; cover_url: string | null; price_cents: number;
    views: number; likes: number; reply_count: number; created_at: string; author_id: string | null;
    board_slug: string; board_name: string; board_price_cents: number; board_visibility: string;
    purchased: number; board_joined: number; board_followed: number; favorite_count: number;
  }>(
    db,
    `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count, t.created_at, t.author_id,
            b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents, b.visibility AS board_visibility,
            (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
            (SELECT COUNT(*) FROM community_board_memberships m WHERE m.board_id = b.id AND m.user_id = ?) AS board_joined,
            (SELECT COUNT(*) FROM community_board_follows cf WHERE cf.board_id = b.id AND cf.user_id = ?) AS board_followed,
            (SELECT COUNT(*) FROM community_favorites f WHERE f.thread_id = t.id) AS favorite_count
       FROM community_threads t JOIN community_boards b ON b.id = t.board_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.last_activity_at DESC LIMIT ?`,
    [trendingUserId, trendingUserId, trendingUserId, ...args, windowSize],
  ); // 候选窗口
  const heats = rankByHeat(
    rows.map((row) => ({ id: row.id, likes: row.likes, replies: row.reply_count, views: row.views, favorites: row.favorite_count, createdAt: row.created_at })),
    undefined,
    { likes: cfg.heat.likes, replies: cfg.heat.replies, views: cfg.heat.views, favorites: cfg.heat.favorites, gravity: cfg.heat.gravity },
  ); // 自研热度排序
  const byId = new Map(rows.map((row) => [row.id, row])); // 主键 → 行，便于回查
  const items = heats.slice(0, limit).map((hit) => {
    const row = byId.get(hit.id)!; // 回查业务行
    const boardOpen = // 与列表 / 详情同口径
      !(row.board_price_cents > 0 && row.board_joined === 0 && trendingLevel === 0) &&
      !(row.board_visibility === 'followers' && row.board_followed === 0);
    const threadOpen = row.price_cents > 0 && (row.purchased > 0 || trendingLevel > 0 || row.author_id === trendingUserId); // 单帖已购 / VIP / 作者本人
    const locked = !boardOpen && !threadOpen; // 与列表 locked、详情 unlocked 同源
    return {
      id: row.id, // 主键
      title: row.title, // 标题
      summary: row.summary ?? '', // 摘要
      kind: row.kind, // 类型
      cover_url: locked ? '' : row.cover_url, // 锁帖不回封面
      price_cents: row.price_cents, // 定价
      views: row.views, // 浏览数
      likes: row.likes, // 点赞数
      reply_count: row.reply_count, // 回复数
      board_slug: row.board_slug, // 板块
      board_name: row.board_name, // 板块名
      locked, // 是否锁定
      heat: hit.heat, // 热度分
    };
  });
  return c.json({ items, limit, algorithm: 'heat-v1', window: windowSize, weights_source: loaded.source }); // 算法版本 + 候选窗口 + 参数来源
});

// ===== 七、图库：媒体流与聚合分组 =====

/** 图库媒体流：按类型 / 作者 / 帖子 / 板块 / 时间 / 关键词过滤；锁定项不下发地址。 */
communityRouter.get('/community/gallery/items', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读
  const q = typeof c.req.query('q') === 'string' ? (c.req.query('q') as string).trim() : ''; // 关键词
  const kindRaw = typeof c.req.query('kind') === 'string' ? (c.req.query('kind') as string) : ''; // 媒体类型
  const kind = kindRaw === 'image' || kindRaw === 'video' ? kindRaw : ''; // 非法值按全部处理
  const authorId = typeof c.req.query('author_id') === 'string' ? (c.req.query('author_id') as string) : ''; // 作者聚合
  const threadId = typeof c.req.query('thread_id') === 'string' ? (c.req.query('thread_id') as string) : ''; // 帖子聚合
  const boardSlug = typeof c.req.query('board_slug') === 'string' ? (c.req.query('board_slug') as string).trim() : ''; // 板块过滤
  const dateFrom = galleryDateBound(c.req.query('from'), 'start'); // 上传时间下界
  const dateTo = galleryDateBound(c.req.query('to'), 'end'); // 上传时间上界
  const favoritedOnly = ['1', 'true', 'yes'].includes(String(c.req.query('favorited') ?? '')); // 只看我的收藏
  const sort = ['latest', 'oldest', 'favorites'].includes(String(c.req.query('sort'))) ? String(c.req.query('sort')) : 'latest'; // 排序
  const limit = Math.min(Math.max(parseInt(String(c.req.query('limit') ?? '24'), 10) || 24, 1), 60); // 单页上限 60
  const offset = Math.max(parseInt(String(c.req.query('offset') ?? '0'), 10) || 0, 0); // 偏移
  const level = await vipLevel(db, userId); // 当前 VIP 等级
  const where: string[] = ["t.status = 'published'", "b.status = 'active'"]; // 只暴露已发布帖子与正常板块
  const args: unknown[] = []; // 与 where 同步的参数
  if (kind) { where.push('m.kind = ?'); args.push(kind); } // 类型筛选
  if (authorId) { where.push('t.author_id = ?'); args.push(authorId); } // 作者筛选
  if (threadId) { where.push('m.thread_id = ?'); args.push(threadId); } // 帖子筛选
  if (boardSlug) { where.push('b.slug = ?'); args.push(boardSlug); } // 板块筛选
  if (dateFrom) { where.push('m.created_at >= ?'); args.push(dateFrom); } // 时间下界
  if (dateTo) { where.push('m.created_at <= ?'); args.push(dateTo); } // 时间上界
  if (q) { where.push('(t.title LIKE ? OR t.summary LIKE ? OR t.body LIKE ? OR u.display_name LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); } // 关键词：正文与作者都参与命中
  if (favoritedOnly) { where.push('EXISTS (SELECT 1 FROM gallery_favorites gf WHERE gf.media_id = m.id AND gf.user_id = ?)'); args.push(userId); } // 我的收藏
  const order = // 排序：默认最新
    sort === 'oldest' ? 'm.created_at ASC'
    : sort === 'favorites' ? '(SELECT COUNT(*) FROM gallery_favorites gf2 WHERE gf2.media_id = m.id) DESC, m.created_at DESC'
    : 'm.created_at DESC';
  const from =
    `FROM community_thread_media m
     JOIN community_threads t ON t.id = m.thread_id
     JOIN community_boards b ON b.id = t.board_id
     LEFT JOIN users u ON u.id = t.author_id`; // 复用同一张媒体表
  const totalRow = await one<{ n: number }>(db, `SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')}`, args); // 真分页总数
  const rows = await many<Record<string, unknown> & {
    id: string; thread_id: string; kind: string; url: string; poster_url: string | null; storage_key: string | null; poster_key: string | null;
    mime: string; size_bytes: number; duration_seconds: number; width: number; height: number; created_at: string;
    thread_title: string; thread_summary: string; price_cents: number; author_id: string | null;
    board_slug: string; board_name: string; board_price_cents: number; board_visibility: string;
    author_name: string | null; purchased: number; board_joined: number; board_followed: number; favorited: number; favorite_count: number;
  }>(
    db,
    `SELECT m.id, m.thread_id, m.kind, m.url, m.poster_url, m.storage_key, m.poster_key,
            m.mime, m.size_bytes, m.duration_seconds, m.width, m.height, m.sort_order, m.created_at,
            t.title AS thread_title, t.summary AS thread_summary, t.price_cents, t.author_id,
            b.slug AS board_slug, b.name AS board_name, b.price_cents AS board_price_cents, b.visibility AS board_visibility,
            u.display_name AS author_name,
            (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
            (SELECT COUNT(*) FROM community_board_memberships bm WHERE bm.board_id = b.id AND bm.user_id = ?) AS board_joined,
            (SELECT COUNT(*) FROM community_board_follows bf WHERE bf.board_id = b.id AND bf.user_id = ?) AS board_followed,
            (SELECT COUNT(*) FROM gallery_favorites gf WHERE gf.media_id = m.id AND gf.user_id = ?) AS favorited,
            (SELECT COUNT(*) FROM gallery_favorites gf WHERE gf.media_id = m.id) AS favorite_count
     ${from}
     WHERE ${where.join(' AND ')}
     ORDER BY ${order}
     LIMIT ? OFFSET ?`,
    [userId, userId, userId, userId, ...args, limit, offset],
  ); // 媒体 + 帖子 + 板块 + 个人准入事实一次取回
  const items = await Promise.all(rows.map(async (row) => {
    const visible = mediaAccess(row, userId, level); // 与详情 / 附件同口径
    return {
      id: row.id, // 媒体主键
      thread_id: row.thread_id, // 原帖
      kind: row.kind, // 图片 / 视频
      mime: row.mime, // MIME
      size_bytes: row.size_bytes, // 体积
      duration_seconds: row.duration_seconds, // 视频时长
      width: row.width, // 宽度
      height: row.height, // 高度
      created_at: row.created_at, // 上传时间
      thread_title: row.thread_title, // 原帖标题
      thread_summary: row.thread_summary, // 原帖摘要
      author_id: row.author_id, // 作者
      author_name: row.author_name ?? '', // 作者名
      board_slug: row.board_slug, // 板块 slug
      board_name: row.board_name, // 板块名
      locked: !visible, // 是否被付费墙拦住
      url: visible ? (row.storage_key ? signObjectRef(row.storage_key) : row.url) : '', // 可见才签发
      poster_url: visible ? (row.poster_key ? signObjectRef(row.poster_key) : (row.poster_url ?? '')) : '', // 封面同理
      favorited: row.favorited > 0, // 我是否已收藏
      favorite_count: row.favorite_count, // 收藏总数
    };
  }));
  return c.json({ items, total: totalRow?.n ?? 0, offset, limit, sort, vip_level: level }); // 输出响应
});

/** 图库聚合：按帖 / 按作者分组，只聚合当前用户可见的媒体。 */
communityRouter.get('/community/gallery/collections', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名可读
  const group = c.req.query('group') === 'author' ? 'author' : 'thread'; // 分组维度
  const kindRaw = typeof c.req.query('kind') === 'string' ? (c.req.query('kind') as string) : ''; // 媒体类型
  const kind = kindRaw === 'image' || kindRaw === 'video' ? kindRaw : ''; // 非法值按全部处理
  const q = typeof c.req.query('q') === 'string' ? (c.req.query('q') as string).trim() : ''; // 关键词
  const authorId = typeof c.req.query('author_id') === 'string' ? (c.req.query('author_id') as string) : ''; // 作者聚合入口
  const boardSlug = typeof c.req.query('board_slug') === 'string' ? (c.req.query('board_slug') as string).trim() : ''; // 板块过滤
  const dateFrom = galleryDateBound(c.req.query('from'), 'start'); // 上传时间下界
  const dateTo = galleryDateBound(c.req.query('to'), 'end'); // 上传时间上界
  const limit = Math.min(Math.max(parseInt(String(c.req.query('limit') ?? '24'), 10) || 24, 1), 60); // 单页上限 60
  const offset = Math.max(parseInt(String(c.req.query('offset') ?? '0'), 10) || 0, 0); // 偏移
  const level = await vipLevel(db, userId); // VIP 等级
  const where: string[] = ["t.status = 'published'", "b.status = 'active'"]; // 只聚合公开内容
  const args: unknown[] = []; // 与 where 同步的参数
  if (kind) { where.push('m.kind = ?'); args.push(kind); } // 类型筛选
  if (authorId) { where.push('t.author_id = ?'); args.push(authorId); } // 作者筛选
  if (boardSlug) { where.push('b.slug = ?'); args.push(boardSlug); } // 板块筛选
  if (dateFrom) { where.push('m.created_at >= ?'); args.push(dateFrom); } // 时间下界
  if (dateTo) { where.push('m.created_at <= ?'); args.push(dateTo); } // 时间上界
  if (q) { where.push('(t.title LIKE ? OR t.summary LIKE ? OR u.display_name LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); } // 关键词
  const rows = await many<Record<string, unknown> & {
    id: string; thread_id: string; kind: string; url: string; poster_url: string | null; storage_key: string | null; poster_key: string | null; created_at: string;
    thread_title: string; price_cents: number; author_id: string | null;
    board_price_cents: number; board_visibility: string; author_name: string | null;
    purchased: number; board_joined: number; board_followed: number;
  }>(
    db,
    `SELECT m.id, m.thread_id, m.kind, m.url, m.poster_url, m.storage_key, m.poster_key, m.created_at,
            t.title AS thread_title, t.price_cents, t.author_id,
            b.price_cents AS board_price_cents, b.visibility AS board_visibility,
            u.display_name AS author_name,
            (SELECT COUNT(*) FROM community_purchases p WHERE p.thread_id = t.id AND p.user_id = ?) AS purchased,
            (SELECT COUNT(*) FROM community_board_memberships bm WHERE bm.board_id = b.id AND bm.user_id = ?) AS board_joined,
            (SELECT COUNT(*) FROM community_board_follows bf WHERE bf.board_id = b.id AND bf.user_id = ?) AS board_followed
       FROM community_thread_media m
       JOIN community_threads t ON t.id = m.thread_id
       JOIN community_boards b ON b.id = t.board_id
       LEFT JOIN users u ON u.id = t.author_id
      WHERE ${where.join(' AND ')}
      ORDER BY m.created_at DESC
      LIMIT 2000`,
    [userId, userId, userId, ...args],
  ); // 聚合上限 2000 条原始媒体
  interface CollectionGroup {
    key: string; label: string; thread_id: string; author_id: string | null; author_name: string;
    count: number; cover: typeof rows[number]; created_at: string;
  }
  const groups = new Map<string, CollectionGroup>(); // 分组累加器
  for (const row of rows) {
    if (!mediaAccess(row, userId, level)) continue; // 不可见媒体不参与聚合
    const key = group === 'author' ? (row.author_id ?? '') : row.thread_id; // 分组键
    const existing = groups.get(key); // 已有分组
    if (existing) { existing.count += 1; continue; } // 计数累加
    groups.set(key, {
      key, // 分组键
      label: group === 'author' ? (row.author_name ?? '未知作者') : row.thread_title, // 展示名
      thread_id: row.thread_id, // 原帖
      author_id: row.author_id, // 作者
      author_name: row.author_name ?? '', // 作者名
      count: 1, // 媒体数
      cover: row, // 封面媒体
      created_at: row.created_at, // 最新时间
    });
  }
  const all = [...groups.values()]; // 全部分组
  const page = all.slice(offset, offset + limit); // 内存分页：分组后再切页
  const collections = await Promise.all(page.map(async (item) => ({
    key: item.key, // 分组键
    label: item.label, // 展示名
    thread_id: item.thread_id, // 原帖
    author_id: item.author_id, // 作者
    author_name: item.author_name, // 作者名
    count: item.count, // 媒体数
    created_at: item.created_at, // 最新时间
    cover_url: item.cover.poster_key
      ? signObjectRef(item.cover.poster_key) // 优先封面
      : item.cover.storage_key
        ? signObjectRef(item.cover.storage_key) // 其次媒体本体
        : (item.cover.poster_url || item.cover.url), // 直链原样返回
  })));
  return c.json({ collections, total: all.length, offset, limit, group }); // 输出响应
});

// ===== 八、圈子（circles） =====

/** 圈子列表：仅 active；支持可见性 / 分类 / 关键词过滤与分页；匿名仅看到公开投影。 */
communityRouter.get('/circles', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 公开列表未挂强制门禁，匿名时无用户上下文
  const visibility = typeof c.req.query('visibility') === 'string' ? (c.req.query('visibility') as string) : undefined; // 可见性过滤
  const category = typeof c.req.query('category') === 'string' ? (c.req.query('category') as string) : undefined; // 分类过滤
  const keyword = typeof c.req.query('keyword') === 'string' ? (c.req.query('keyword') as string) : undefined; // 关键词
  const page = Number.parseInt(String(c.req.query('page') ?? '1'), 10) || 1; // 页码，默认 1
  const limitRaw = Number.parseInt(String(c.req.query('limit') ?? '20'), 10) || 20; // 页长，默认 20
  const where: string[] = ["status = 'active'"]; // 只看正常圈子
  const params: unknown[] = []; // 与 where 同步参数
  if (visibility) { where.push('visibility = ?'); params.push(visibility); } // 可见性过滤
  if (category) { where.push('category = ?'); params.push(category); } // 分类过滤
  if (keyword) { where.push('(name LIKE ? OR intro LIKE ?)'); const like = `%${keyword}%`; params.push(like, like); } // 关键词过滤
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''; // 拼 WHERE 子句
  const totalRow = await one<{ count: number }>(db, `SELECT COUNT(*) AS count FROM circles ${whereSql}`, params); // 总数
  const limit = Math.min(50, Math.max(1, limitRaw)); // 单页上限 50
  const offset = (Math.max(1, page) - 1) * limit; // 偏移
  const rows = await many<CircleRow>(db, `SELECT * FROM circles ${whereSql} ORDER BY created_at DESC, slug ASC LIMIT ? OFFSET ?`, [...params, limit, offset]); // 圈子行
  const items = await Promise.all(rows.map((row) => projectCircle(db, row, userId || undefined))); // 投影剥离敏感字段并附关系
  return c.json({ items, total: totalRow?.count ?? 0, page, limit }); // 列表响应
});

/** 圈子详情：成员数 + 我是否成员 + 我的角色；private 圈子非成员 403。 */
communityRouter.get('/circles/:slug', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const slug = String(c.req.param('slug') ?? ''); // 圈子别名
  const circle = await one<CircleRow>(db, 'SELECT * FROM circles WHERE slug = ?', [slug]); // 取圈子
  if (!circle) throw new AppError('NOT_FOUND', '圈子不存在'); // 未命中 404
  const userId = c.get('user')?.id ?? ''; // 当前用户
  await assertCircleVisible(db, circle, userId || undefined); // 私密圈子门禁
  return c.json({ circle: await projectCircle(db, circle, userId || undefined) }); // 投影响应
});

/** 成员名单：仅 active 成员可读；owner / admin 额外看到待审名单。 */
communityRouter.get('/circles/:slug/members', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const circle = await one<CircleRow>(db, 'SELECT * FROM circles WHERE slug = ?', [c.req.param('slug')]); // 取圈子
  if (!circle) throw new AppError('NOT_FOUND', '圈子不存在'); // 未命中 404
  const userId = c.get('user')?.id ?? ''; // 当前用户（匿名空串）
  const me = await membershipOf(db, circle.id, userId); // 我的关系行
  assertActiveMember(me); // 成员门禁：非 active 抛 403
  const items = await many<Record<string, unknown>>(
    db,
    `SELECT m.user_id, m.role, m.status, m.joined_at,
            u.display_name AS name, u.member_no AS member_no
       FROM circle_members m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.circle_id = ? AND m.status = 'active'
      ORDER BY m.role = 'owner' DESC, m.joined_at ASC, m.user_id ASC`,
    [circle.id],
  ); // 活跃成员名单
  const pending = canManage(me)
    ? await many<Record<string, unknown>>(
        db,
        `SELECT m.user_id, m.role, m.status, m.joined_at,
                u.display_name AS name, u.member_no AS member_no
           FROM circle_members m LEFT JOIN users u ON u.id = m.user_id
          WHERE m.circle_id = ? AND m.status = 'pending'
          ORDER BY m.joined_at ASC, m.user_id ASC`,
        [circle.id],
      )
    : []; // 待审名单：仅 owner / admin 可见
  const memberCountRow = await one<{ count: number }>(db, "SELECT COUNT(*) AS count FROM circle_members WHERE circle_id = ? AND status = 'active'", [circle.id]); // 活跃成员数
  return c.json({ items, pending, member_count: memberCountRow?.count ?? 0 }); // 名单 + 待审 + 成员数
});

/** 圈内动态流：仅 active 成员可读，按时间倒序。 */
communityRouter.get('/circles/:slug/posts', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const circle = await one<CircleRow>(db, 'SELECT * FROM circles WHERE slug = ?', [c.req.param('slug')]); // 取圈子
  if (!circle) throw new AppError('NOT_FOUND', '圈子不存在'); // 未命中 404
  const userId = c.get('user')?.id ?? ''; // 当前用户
  const me = await membershipOf(db, circle.id, userId); // 我的关系行
  assertActiveMember(me); // 成员门禁
  const items = await many<Record<string, unknown>>(
    db,
    `SELECT p.id, p.thread_id, p.author_id, p.body, p.created_at,
            u.display_name AS author_name, u.member_no AS author_member_no
       FROM circle_posts p LEFT JOIN users u ON u.id = p.author_id
      WHERE p.circle_id = ? ORDER BY p.created_at DESC, p.id DESC LIMIT 50`,
    [circle.id],
  ); // 动态流
  return c.json({ items }); // 输出响应
});

/** 圈内公告流：仅 active 成员可读，按时间倒序。 */
communityRouter.get('/circles/:slug/notices', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const circle = await one<CircleRow>(db, 'SELECT * FROM circles WHERE slug = ?', [c.req.param('slug')]); // 取圈子
  if (!circle) throw new AppError('NOT_FOUND', '圈子不存在'); // 未命中 404
  const userId = c.get('user')?.id ?? ''; // 当前用户
  const me = await membershipOf(db, circle.id, userId); // 我的关系行
  assertActiveMember(me); // 成员门禁
  const items = await many<Record<string, unknown>>(
    db,
    `SELECT n.id, n.author_id, n.body, n.created_at,
            u.display_name AS author_name, u.member_no AS author_member_no
       FROM circle_notices n LEFT JOIN users u ON u.id = n.author_id
      WHERE n.circle_id = ? ORDER BY n.created_at DESC, n.id DESC LIMIT 50`,
    [circle.id],
  ); // 公告流
  return c.json({ items }); // 输出响应
});

// ===== 九、付费资产（assets） =====

/** 资产类型合法枚举：与建表 CHECK 及发布入参一致。 */
const ASSET_KINDS = ['article', 'download', 'gallery', 'video'] as const;

/** 解析资产媒体数组；历史行没有 media_json 或脏 JSON 时返回空数组，避免详情 500。 */
function parseMedia(raw: unknown): Array<{ kind: 'image' | 'video'; url: string; poster_url: string | null }> {
  if (typeof raw !== 'string' || !raw.trim()) return []; // 空值 / 非字符串回落空数组
  try {
    const parsed: unknown = JSON.parse(raw); // 解析媒体 JSON
    if (!Array.isArray(parsed)) return []; // 非数组回落
    return parsed
      .filter((item): item is { kind: 'image' | 'video'; url: string; poster_url?: string | null } => {
        if (!item || typeof item !== 'object') return false; // 非对象丢弃
        const row = item as Record<string, unknown>; // 窄化
        return (row.kind === 'image' || row.kind === 'video') && typeof row.url === 'string' && row.url.length > 0; // 校验类型与地址
      })
      .map((item) => ({ kind: item.kind, url: item.url, poster_url: typeof item.poster_url === 'string' ? item.poster_url : null })); // 归一 poster_url
  } catch {
    return []; // 脏 JSON 回落空数组
  }
}

/** 是否已购买某资产。 */
async function assetPurchased(db: Db, userId: string, assetId: string): Promise<boolean> {
  return !!(await one(db, 'SELECT 1 AS ok FROM asset_purchases WHERE user_id = ? AND asset_id = ?', [userId, assetId])); // 已购记录
}

/** 资产是否可读：免费 / 已购 / VIP 免费资产 / 作者本人。 */
async function assetHasAccess(db: Db, userId: string, asset: { id: string; price_cents: number; vip_free: number; author_id: string | null }): Promise<boolean> {
  if (asset.price_cents <= 0) return true; // 免费资产
  if (asset.author_id === userId) return true; // 作者可看自己的作品
  if (asset.vip_free === 1 && (await vipLevel(db, userId)) > 0) return true; // VIP 免费
  return assetPurchased(db, userId, asset.id); // 已购
}

/** 资产列表项：公开字段 + 当前用户是否已解锁。 */
async function assetListItem(db: Db, userId: string, row: Record<string, unknown> & { id: string; price_cents: number; vip_free: number; author_id: string | null }) {
  const access = await assetHasAccess(db, userId, row); // 可读判定
  return {
    code: row.code, // 资产编码
    kind: row.kind, // 类型
    title: row.title, // 标题
    summary: row.summary, // 摘要
    cover_url: row.cover_url, // 封面
    price_cents: row.price_cents, // 定价
    vip_free: row.vip_free === 1, // 是否 VIP 免费
    views: row.views, // 浏览数
    sales: row.sales, // 销量
    updated_at: row.updated_at, // 更新时间
    unlocked: access, // 是否已解锁
  };
}

/** 资产列表：按类型 / 关键词过滤；匿名可读，登录后附带「是否已购」。 */
communityRouter.get('/assets', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名请求无用户：付费墙按未购买处理
  const rawKind = typeof c.req.query('kind') === 'string' && c.req.query('kind') !== 'all' ? (c.req.query('kind') as string) : ''; // 类型原始值
  if (rawKind && !ASSET_KINDS.includes(rawKind as (typeof ASSET_KINDS)[number])) {
    throw new AppError('VALIDATION_FAILED', '资产类型非法', { param: 'kind', allowed: [...ASSET_KINDS] }); // 非法枚举 400
  }
  const kind = rawKind; // 合法类型或空串（不过滤）
  const q = typeof c.req.query('q') === 'string' ? (c.req.query('q') as string).trim() : ''; // 关键词
  const limit = parseLimit(c.req.query('limit'), 60, 100); // 默认 60，上限 100
  const offset = parseOffset(c.req.query('offset')); // 0 起算
  const where = ["status = 'published'"]; // 只回已发布
  const args: unknown[] = []; // 与 where 同步参数
  if (kind) { where.push('kind = ?'); args.push(kind); } // 类型过滤
  if (q) { where.push('(title LIKE ? OR summary LIKE ?)'); args.push(`%${q}%`, `%${q}%`); } // 关键词
  const whereSql = where.join(' AND '); // 列表与计数共用同一 WHERE
  const totalRow = await one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM paid_assets WHERE ${whereSql}`, args); // 同口径总数
  const rows = await many<Record<string, unknown> & { id: string; price_cents: number; vip_free: number; author_id: string | null }>(
    db,
    `SELECT id, code, kind, title, summary, cover_url, price_cents, vip_free, author_id, views, sales, updated_at FROM paid_assets WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...args, limit, offset],
  ); // 资产行
  const items = await Promise.all(rows.map((row) => assetListItem(db, userId, row))); // 逐条投影
  return c.json({ items, total: totalRow?.total ?? 0, offset, limit, vip_level: await vipLevel(db, userId) }); // 列表响应
});

/** 资产详情：未解锁时只给摘要，正文与文件地址隐藏；匿名可读。 */
communityRouter.get('/assets/:code', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const userId = c.get('user')?.id ?? ''; // 匿名请求无用户：付费墙按未购买处理
  const asset = await one<Record<string, unknown> & {
    id: string; body: string; file_url: string | null; price_cents: number; vip_free: number; author_id: string | null;
  }>(db, 'SELECT * FROM paid_assets WHERE code = ? AND status = \'published\'', [c.req.param('code')]); // 取已发布资产
  if (!asset) throw new AppError('NOT_FOUND', '资产不存在或已下架'); // 不存在 / 已下架 404
  const access = await assetHasAccess(db, userId, asset); // 可读判定
  const preview = asset.kind === 'article' ? String(asset.body ?? '').slice(0, 220) : ''; // 阅读类给一段试读
  return c.json({
    asset: {
      code: asset.code, // 编码
      kind: asset.kind, // 类型
      title: asset.title, // 标题
      summary: asset.summary, // 摘要
      cover_url: asset.cover_url, // 封面
      price_cents: asset.price_cents, // 定价
      vip_free: asset.vip_free === 1, // VIP 免费标记
      views: Number(asset.views) + 1, // 浏览数：只读阶段不写自增，响应仍按 Node 形状 +1
      sales: asset.sales, // 销量
      updated_at: asset.updated_at, // 更新时间
      unlocked: access, // 是否解锁
      body: access ? asset.body : preview, // 未解锁只给试读段
      file_url: access ? asset.file_url : null, // 未解锁不下发文件地址
      media: access ? parseMedia(asset.media_json) : [], // 未解锁不下发媒体数组
    },
  });
});

// ===== 十、公开目录：VIP 套餐 / 商城商品 =====

/** VIP 套餐：只回 active，perks JSON 字符串解析为数组。 */
communityRouter.get('/vip/plans', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const plans = await many<{ code: string; name: string; level: number; price_cents: number; duration_days: number; perks: string }>(
    db,
    'SELECT code, name, level, price_cents, duration_days, perks FROM vip_plans WHERE active = 1 ORDER BY sort_order',
  ); // 套餐行
  return c.json({ plans: plans.map((plan) => ({ ...plan, perks: JSON.parse(plan.perks) as string[] })) }); // perks 解析为数组
});

/** 独立商城商品列表：自动发货商品按剩余卡密算可售库存。 */
communityRouter.get('/shop/products', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const rows = await many<Record<string, unknown>>(
    db,
    `SELECT p.code, p.name, p.summary, p.kind, p.price_cents, p.cover_url, p.stock, p.delivery_note,
            CASE WHEN p.kind = 'virtual_auto'
              THEN (SELECT COUNT(*) FROM shop_card_keys k WHERE k.product_id = p.id AND k.status = 'unused')
              ELSE p.stock END AS available
       FROM shop_products p WHERE p.status = 'active' ORDER BY p.sort_order`,
  ); // 商品行带可售库存
  return c.json({ products: rows }); // 输出响应
});

// ===== 圈子业务层小工具（从 circles/service.ts 只读部分移植为异步实现） =====

/** circles 表行结构（与 40-circles.sql 一一对应） */
interface CircleRow {
  id: string; // 内部主键
  slug: string; // 对外标识
  name: string; // 名称
  intro: string; // 简介
  cover_url: string | null; // 封面
  owner_id: string; // 圈主
  visibility: 'public' | 'private'; // 可见性
  join_mode: 'open' | 'approve' | 'invite'; // 加入方式
  member_limit: number; // 成员上限
  category: string | null; // 分类
  status: 'active' | 'archived'; // 状态
  invite_code: string | null; // 邀请码（投影剥离）
  created_at: string; // 创建时间
}

/** circle_members 表行结构 */
interface MemberRow {
  circle_id: string; // 圈子主键
  user_id: string; // 用户主键
  role: 'owner' | 'admin' | 'member'; // 角色
  status: 'pending' | 'active' | 'left'; // 关系状态
  joined_at: string; // 加入时间
}

/** 取某用户在指定圈子的关系行；无关系返回 null。 */
async function membershipOf(db: Db, circleId: string, userId: string): Promise<MemberRow | null> {
  return one<MemberRow>(db, 'SELECT * FROM circle_members WHERE circle_id = ? AND user_id = ?', [circleId, userId]); // 单行关系
}

/** active 成员数（pending / left 不计入成员上限与名单）。 */
async function countActiveMembers(db: Db, circleId: string): Promise<number> {
  const row = await one<{ count: number }>(db, "SELECT COUNT(*) AS count FROM circle_members WHERE circle_id = ? AND status = 'active'", [circleId]); // 活跃成员计数
  return row?.count ?? 0; // 无行回落 0
}

/** 判定用户是否为圈子管理员（owner / admin，且关系有效）。 */
function canManage(member: MemberRow | null | undefined): boolean {
  return !!member && member.status === 'active' && (member.role === 'owner' || member.role === 'admin'); // owner / admin 且 active
}

/** 可见性门禁：private 圈子仅 active 成员可看；public 不限制。非成员访问 private 抛 403。 */
async function assertCircleVisible(db: Db, circle: CircleRow, userId?: string): Promise<void> {
  if (circle.visibility === 'public') return; // public 不限制
  if (!userId) throw new AppError('FORBIDDEN', '该圈子为私密圈子，仅成员可见'); // 匿名访问私密圈拦截
  const me = await membershipOf(db, circle.id, userId); // 查我的关系行
  if (!me || me.status !== 'active') throw new AppError('FORBIDDEN', '该圈子为私密圈子，仅成员可见'); // 非 active 成员拦截
}

/** 成员门禁：动态流 / 公告 / 名单要求当前用户为 active 成员，否则 403。 */
function assertActiveMember(member: MemberRow | null | undefined): void {
  if (!member || member.status !== 'active') throw new AppError('FORBIDDEN', '仅圈子成员可访问'); // 非 active 拦截
}

/** 对外圈子投影：剥离 invite_code 等敏感字段，附成员数与当前用户关系。 */
async function projectCircle(db: Db, circle: CircleRow, userId?: string) {
  const member = userId ? await membershipOf(db, circle.id, userId) : undefined; // 我的关系行
  return {
    slug: circle.slug, // 标识
    name: circle.name, // 名称
    intro: circle.intro, // 简介
    cover_url: circle.cover_url, // 封面
    owner_id: circle.owner_id, // 圈主
    visibility: circle.visibility, // 可见性
    join_mode: circle.join_mode, // 加入方式
    member_limit: circle.member_limit, // 成员上限
    category: circle.category, // 分类
    status: circle.status, // 状态
    member_count: await countActiveMembers(db, circle.id), // 活跃成员数
    i_am_member: !!member && member.status === 'active', // 我是否成员
    my_role: member && member.status === 'active' ? member.role : null, // 我的角色
  };
}
