/**
 * 社区写操作（阶段 3，Cloudflare 版）。
 *
 * 由 Node 版 `services/mim-api/src/routes/community.ts` 写路径移植：
 *   - 发帖：POST /community/threads（板块准入 + 等级门槛 + 标签 / 媒体落库）
 *   - 回复：POST /community/threads/:id/replies（锁定帖拒绝、付费帖需解锁、楼中楼父帖校验）
 *   - 点赞：POST /community/threads/:id/like（点赞幂等）；DELETE /community/threads/:id/like（取消幂等）
 *   - 收藏：POST /community/favorites/:threadId；DELETE /community/favorites/:threadId（幂等）
 *   - 我的收藏：GET /community/favorites（分页）
 *   - 通知：GET /community/notifications（分页 + 未读数）；POST /community/notifications/read（全部 / 按 id）
 *   - 举报：POST /security/reports（线程 / 回复，重复 open 举报幂等返回）
 *
 * 与 Node 版的运行期差异（均由边缘能力决定，不是业务口径变化）：
 *   1. 数据层全部走 D1 异步助手 one / many / exec / batch / stmt，无同步 prepare；
 *   2. 发帖 / 回复的内容审核、图形验证码、滑动窗口频控、推荐分回写依赖上游服务或本地缓存，
 *      本阶段未迁入（见阶段清单），不影响落库与权限校验口径；
 *   3. 作者编辑 / 删除帖、版主处置、举报工作台属后台治理面，不在本文件范围。
 */

import { Hono } from 'hono'; // 轻量路由容器
import type { Context } from 'hono'; // 上下文类型
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常与时间有序主键
import { batch, exec, many, one, stmt, type Db } from '../db.js'; // D1 异步助手
import type { AppEnv, AuthUser } from '../types.js'; // 绑定与用户视图

export const communityWriteRouter = new Hono<AppEnv>();

// ===== 一、共享小工具（口径照抄 Node 版 community.ts 同名辅助函数） =====

/** 当前 UTC 时间（ISO-8601），与 Node 版 now() 同形 */
const now = (): string => new Date().toISOString();

/** 解析请求体：不是 JSON 对象一律 400 */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null); // 非法 JSON 归一为 null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象'); // 对象才接受
  return raw as unknown as Record<string, unknown>; // 收窄类型
}

/** 强制取登录用户；门禁已保证，这里再兜一层防中间件漏挂 */
function requireUser(c: Context<AppEnv>): AuthUser {
  const user = c.get('user'); // 上下文变量由 authGate 填充
  if (!user) throw new AppError('AUTH_UNAUTHORIZED', '缺少登录凭证'); // 无用户视图按未认证处理
  return user; // 返回最小用户视图
}

/** 当前有效 VIP 等级；0 表示非会员 */
async function vipLevel(db: Db, userId: string): Promise<number> {
  const row = await one<{ level: number }>( // 取最高等级的有效会员
    db,
    "SELECT level FROM vip_memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY level DESC LIMIT 1",
    [userId, now()],
  );
  return row?.level ?? 0; // 无有效会员回落 0
}

/** 当前用户等级：积分 / 订单口径与 Node 版一致，封顶 10 级 */
async function levelOfUser(db: Db, userId: string): Promise<number> {
  const pointsRow = await one<{ points: number }>(db, 'SELECT points FROM wallets WHERE user_id = ?', [userId]); // 积分余额
  const points = pointsRow?.points ?? 0; // 钱包行缺失按 0
  const ordersRow = await one<{ count: number }>(db, 'SELECT COUNT(*) AS count FROM shop_orders WHERE user_id = ?', [userId]); // 历史订单数
  const orders = ordersRow?.count ?? 0; // 订单计数缺失按 0
  return Math.min(10, 1 + Math.floor(points / 300) + Math.floor(orders / 3)); // 与 Node 版同一公式
}

/** 板块访问：付费门槛 + followers 可见性；版主 / 创建者不受关注限制 */
async function hasBoardAccess(db: Db, userId: string, boardId: string, boardPriceCents?: number): Promise<boolean> {
  const board = await one<{ price_cents: number; visibility: string; created_by: string | null; moderator_id: string | null }>(
    db,
    'SELECT id, price_cents, visibility, created_by, moderator_id FROM community_boards WHERE id = ?',
    [boardId],
  ); // 取板块准入事实
  if (!board) return false; // 板块不存在
  const price = boardPriceCents ?? board.price_cents; // 调用方可显式覆盖定价
  if (price > 0 && (await vipLevel(db, userId)) === 0) { // 付费板块且非 VIP：需加入记录
    const joined = await one(db, 'SELECT 1 AS ok FROM community_board_memberships WHERE board_id = ? AND user_id = ?', [boardId, userId]); // 加入记录
    if (!joined) return false; // 未加入拦截
  }
  if (board.visibility === 'followers' && board.created_by !== userId && board.moderator_id !== userId) { // 关注可见板块
    const followed = await one(db, 'SELECT 1 AS ok FROM community_board_follows WHERE board_id = ? AND user_id = ?', [boardId, userId]); // 关注记录
    if (!followed) return false; // 未关注拦截
  }
  return true; // 通过准入
}

/** 当前用户是否有权读某帖：免费 / 作者本人 / 已购 / VIP */
async function hasThreadAccess(db: Db, userId: string, threadId: string, priceCents: number): Promise<boolean> {
  if (priceCents <= 0) return true; // 免费帖直接放行
  if (await one(db, 'SELECT 1 AS ok FROM community_threads WHERE id = ? AND author_id = ?', [threadId, userId])) return true; // 作者本人
  if ((await vipLevel(db, userId)) > 0) return true; // VIP 放行
  return !!(await one(db, 'SELECT 1 AS ok FROM community_purchases WHERE user_id = ? AND thread_id = ?', [userId, threadId])); // 已购凭据
}

/** 站内通知：落一条收件箱；自己触发自己、收件人为空时跳过 */
async function notify(
  db: Db,
  input: { userId: string | null | undefined; kind: string; threadId?: string | null; postId?: string | null; actorId: string; content: string },
): Promise<void> {
  if (!input.userId || input.userId === input.actorId) return; // 无收件人或自通知不落库
  await exec(
    db,
    `INSERT INTO community_notifications (id, user_id, kind, thread_id, post_id, actor_id, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [`notif-${uuidv7()}`, input.userId, input.kind, input.threadId ?? null, input.postId ?? null, input.actorId, input.content.slice(0, 120), now()],
  ); // 摘要截断 120 字，与 Node 版一致
}

/** 标签合法字符：中文 / 字母 / 数字 / 下划线 / 短横 / 井号 / 间隔号 / 空格 */
const TAG_NAME_RE = /^[\p{L}\p{N}_#·\- ]{2,12}$/u;

/** 标签归一化：去首尾空白、折叠内部空格、小写；非法返回 null */
function normalizeTag(raw: string): { slug: string; name: string } | null {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' '); // 折叠连续空白
  if (name.length < 2 || name.length > 12) return null; // 长度 2–12 字
  if (!TAG_NAME_RE.test(name)) return null; // 字符白名单校验
  return { slug: name.toLowerCase(), name }; // slug 为去重键，name 保留原始文案
}

/** 分页参数归一：limit 1–50 缺省 20，offset ≥ 0 */
function pagination(c: Context<AppEnv>): { limit: number; offset: number } {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '20', 10) || 20, 1), 50); // 单页上限 50
  const offset = Math.max(parseInt(c.req.query('offset') ?? '0', 10) || 0, 0); // 偏移不允许为负
  return { limit, offset }; // 回传归一值
}

// ===== 二、发帖 =====

/** 合法帖型枚举，与 community_threads.kind CHECK 对齐 */
const THREAD_KINDS = ['text', 'video', 'gallery', 'series', 'qa', 'poll'] as const;

/** POST /community/threads：发帖 */
communityWriteRouter.post('/community/threads', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const boardSlug = String(body.board_slug ?? '').trim(); // 板块标识
  const title = String(body.title ?? '').trim(); // 标题
  const summary = String(body.summary ?? '').trim(); // 摘要（可选）
  const content = String(body.body ?? ''); // 正文
  if (!boardSlug || boardSlug.length > 40) throw new AppError('VALIDATION_FAILED', '板块标识不能为空', { field: 'board_slug' }); // 板块校验
  if (title.length < 4 || title.length > 80) throw new AppError('VALIDATION_FAILED', '标题需为 4–80 字', { field: 'title' }); // 标题长度
  if (content.length < 10 || content.length > 8000) throw new AppError('VALIDATION_FAILED', '正文需为 10–8000 字', { field: 'body' }); // 正文长度
  if (summary.length > 200) throw new AppError('VALIDATION_FAILED', '摘要不能超过 200 字', { field: 'summary' }); // 摘要长度
  const kind = THREAD_KINDS.includes(body.kind as (typeof THREAD_KINDS)[number]) ? String(body.kind) : 'text'; // 帖型回落 text
  const priceCents = Number(body.price_cents ?? 0); // 定价（分）
  if (!Number.isInteger(priceCents) || priceCents < 0 || priceCents > 100000) throw new AppError('VALIDATION_FAILED', '定价需为 0–100000 分', { field: 'price_cents' }); // 定价区间

  const board = await one<{ id: string; price_cents: number; post_min_level: number; status: string }>(
    c.env.MIM_DB,
    'SELECT id, slug, price_cents, post_min_level, status FROM community_boards WHERE slug = ?',
    [boardSlug],
  ); // 按 slug 取板块
  if (!board) throw new AppError('NOT_FOUND', '板块不存在'); // 404：板块缺失
  if (board.status !== 'active') throw new AppError('FORBIDDEN', '该板块尚未通过审核，暂不可发帖'); // 未过审板块拦截
  if (!(await hasBoardAccess(c.env.MIM_DB, user.id, board.id, board.price_cents))) {
    throw new AppError('FORBIDDEN', '请先加入 / 关注该板块'); // 准入不通过
  }
  if (board.post_min_level > 0 && (await levelOfUser(c.env.MIM_DB, user.id)) < board.post_min_level) {
    throw new AppError('FORBIDDEN', `该板块发帖需 Lv.${board.post_min_level}`, { reason: 'LEVEL_TOO_LOW', required_level: board.post_min_level }); // 等级门槛
  }

  // 标签清洗：逐条归一化 → 同 slug 去重 → 上限 3
  const rawTags = Array.isArray(body.tags) ? (body.tags as unknown[]) : []; // 标签入参
  const normalizedTags: Array<{ slug: string; name: string }> = []; // 去重后合法标签
  for (const rawTag of rawTags) {
    const normalized = normalizeTag(String(rawTag)); // 归一化 + 字符校验
    if (!normalized) throw new AppError('VALIDATION_FAILED', '标签需为 2–12 字，仅含中英文、数字、#、-、_、· 与空格', { reason: 'INVALID_TAG' }); // 非法标签 400
    if (!normalizedTags.some((item) => item.slug === normalized.slug)) normalizedTags.push(normalized); // 同归一化名只留首现
  }
  if (normalizedTags.length > 3) throw new AppError('VALIDATION_FAILED', '每帖最多 3 个标签', { reason: 'TOO_MANY_TAGS' }); // 超上限 400

  // 媒体入参：外链 / 对象键由后续存储阶段校验；本阶段只做形状与长度兜底
  const rawMedia = Array.isArray(body.media) ? (body.media as unknown[]) : []; // 媒体数组
  if (rawMedia.length > 12) throw new AppError('VALIDATION_FAILED', '单帖最多 12 个媒体', { reason: 'TOO_MANY_MEDIA' }); // 媒体上限
  const mediaRows = rawMedia.map((item, index) => {
    const m = (item ?? {}) as Record<string, unknown>; // 单条媒体
    const kindOf = m.kind === 'video' ? 'video' : 'image'; // 图片 / 视频二选一
    const url = String(m.url ?? '').trim(); // 地址
    if (!url || url.length > 500) throw new AppError('VALIDATION_FAILED', '媒体地址不能为空且不超过 500 字', { field: 'media' }); // 地址校验
    return { kind: kindOf, url, posterUrl: m.poster_url ? String(m.poster_url) : null, sort: index }; // 规整后的媒体行
  });

  const threadId = `thread-${uuidv7()}`; // 帖子主键
  const ts = now(); // 发帖时间四处复用，保证口径一致
  const statements = [stmt(c.env.MIM_DB,
    `INSERT INTO community_threads (id, board_id, author_id, title, summary, body, kind, cover_url, price_cents, status, created_at, updated_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    [threadId, board.id, user.id, title, summary, content, kind, body.cover_url ? String(body.cover_url) : null, priceCents, ts, ts, ts],
  )]; // 主帖写入
  mediaRows.forEach((item) => {
    statements.push(stmt(c.env.MIM_DB,
      'INSERT INTO community_thread_media (id, thread_id, kind, url, poster_url, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [`media-${uuidv7()}`, threadId, item.kind, item.url, item.posterUrl, item.sort, ts],
    )); // 媒体随帖同事务落库
  });

  await batch(c.env.MIM_DB, statements); // 主帖 + 媒体一个事务，避免半成品帖

  // 标签字典幂等 upsert + 关系挂载（字典行需先查主键，故在主事务之后逐条补写）
  for (const tag of normalizedTags) {
    await exec(c.env.MIM_DB, 'INSERT OR IGNORE INTO community_tags (id, slug, name, status, created_by, created_at) VALUES (?, ?, ?, \'active\', ?, ?)',
      [`tag-${uuidv7()}`, tag.slug, tag.name, user.id, ts]); // 已存在则保留原行
    const tagRow = await one<{ id: string }>(c.env.MIM_DB, 'SELECT id FROM community_tags WHERE slug = ?', [tag.slug]); // 取回字典主键
    if (tagRow) await exec(c.env.MIM_DB, 'INSERT OR IGNORE INTO community_thread_tags (thread_id, tag_id) VALUES (?, ?)', [threadId, tagRow.id]); // 关系行防重
  }

  return c.json({ thread_id: threadId }, 201); // 与 Node 版 201 响应键名一致
});

// ===== 三、回复 =====

/** 回复归属帖子与准入事实 */
interface ThreadAccessRow {
  price_cents: number; // 帖定价
  author_id: string | null; // 作者
  locked: number; // 锁定标记
  title: string; // 标题
  board_id: string; // 归属板块
  board_price_cents: number; // 板块定价
}

/** 取帖子准入行；不存在返回 null */
async function readThreadAccess(db: Db, threadId: string): Promise<ThreadAccessRow | null> {
  return one<ThreadAccessRow>(
    db,
    `SELECT t.price_cents, t.author_id, t.locked, t.title, b.id AS board_id, b.price_cents AS board_price_cents
       FROM community_threads t JOIN community_boards b ON b.id = t.board_id WHERE t.id = ?`,
    [threadId],
  );
}

/** POST /community/threads/:id/replies：回复（兼容 Node 旧路径 /reply） */
async function postReply(c: Context<AppEnv>): Promise<Response> {
  const user = requireUser(c); // 登录态
  const threadId = c.req.param('id') ?? ''; // 帖子主键（缺参回落空串，下游 404）
  const body = await bodyOf(c); // 请求体
  const content = String(body.content ?? '').trim(); // 回复正文
  const parentId = body.parent_id ? String(body.parent_id) : null; // 楼中楼父回复
  if (content.length < 1 || content.length > 4000) throw new AppError('VALIDATION_FAILED', '回复内容需为 1–4000 字', { field: 'content' }); // 正文长度
  if (parentId && parentId.length > 80) throw new AppError('VALIDATION_FAILED', '父回复标识过长', { field: 'parent_id' }); // 父帖标识长度

  const thread = await readThreadAccess(c.env.MIM_DB, threadId); // 取准入事实
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
  if (thread.locked) throw new AppError('FORBIDDEN', '该帖已被锁定，暂不接受新回复'); // 锁定帖只读
  if (!(await hasBoardAccess(c.env.MIM_DB, user.id, thread.board_id, thread.board_price_cents))) {
    throw new AppError('FORBIDDEN', '请先加入该付费板块'); // 板块准入
  }
  if (!(await hasThreadAccess(c.env.MIM_DB, user.id, threadId, thread.price_cents))) {
    throw new AppError('FORBIDDEN', '请先解锁本帖'); // 付费帖需解锁后回复
  }

  // 楼中楼：父回复必须属于本帖且未软删
  let parentAuthorId: string | null = null; // 父回复作者，用于通知
  if (parentId) {
    const parent = await one<{ author_id: string | null }>(
      c.env.MIM_DB,
      'SELECT author_id FROM community_posts WHERE id = ? AND thread_id = ? AND deleted_at IS NULL',
      [parentId, threadId],
    ); // 校验父回复归属
    if (!parent) throw new AppError('VALIDATION_FAILED', '被回复的楼层不存在'); // 跨帖 / 已删父楼拦截
    parentAuthorId = parent.author_id; // 记作者供通知
  }

  const ts = now(); // 回复时间
  const postId = `post-${uuidv7()}`; // 回复主键
  await exec(c.env.MIM_DB,
    'INSERT INTO community_posts (id, thread_id, author_id, parent_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [postId, threadId, user.id, parentId, content, ts]); // 落回复
  await exec(c.env.MIM_DB, 'UPDATE community_threads SET reply_count = reply_count + 1, last_activity_at = ? WHERE id = ?', [ts, threadId]); // 回帖数 +1 并刷新活跃时间

  const preview = content.slice(0, 60); // 通知摘要
  await notify(c.env.MIM_DB, { userId: thread.author_id, kind: 'reply', threadId, postId, actorId: user.id, content: preview }); // 通知楼主
  if (parentAuthorId) await notify(c.env.MIM_DB, { userId: parentAuthorId, kind: 'reply', threadId, postId, actorId: user.id, content: preview }); // 通知被回复楼层作者

  return c.json({ ok: true, id: postId }, 201); // 与 Node 版 201 响应一致
}
communityWriteRouter.post('/community/threads/:id/replies', postReply); // 任务口径路径
communityWriteRouter.post('/community/threads/:id/reply', postReply); // Node / 前端兼容别名

// ===== 四、点赞 =====

/** POST /community/threads/:id/like：点赞（已赞则幂等保持） */
communityWriteRouter.post('/community/threads/:id/like', async (c) => {
  const user = requireUser(c); // 登录态
  const threadId = c.req.param('id'); // 帖子主键
  const thread = await one<{ author_id: string | null; title: string }>(c.env.MIM_DB, 'SELECT author_id, title FROM community_threads WHERE id = ?', [threadId]); // 点赞通知需要楼主信息
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
  const existing = await one(c.env.MIM_DB, 'SELECT 1 AS ok FROM community_thread_likes WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 已赞记录
  if (existing) return c.json({ liked: true }); // 幂等：重复点赞不重复计数
  await exec(c.env.MIM_DB, 'INSERT INTO community_thread_likes (thread_id, user_id, created_at) VALUES (?, ?, ?)', [threadId, user.id, now()]); // 落点赞关系
  await exec(c.env.MIM_DB, 'UPDATE community_threads SET likes = likes + 1 WHERE id = ?', [threadId]); // 同步计数 +1
  await notify(c.env.MIM_DB, { userId: thread.author_id, kind: 'like', threadId, actorId: user.id, content: thread.title }); // 通知楼主（取消不撤回通知）
  return c.json({ liked: true }); // 响应键名照 Node 版
});

/** DELETE /community/threads/:id/like：取消点赞（未赞则幂等保持） */
communityWriteRouter.delete('/community/threads/:id/like', async (c) => {
  const user = requireUser(c); // 登录态
  const threadId = c.req.param('id'); // 帖子主键
  const thread = await one(c.env.MIM_DB, 'SELECT 1 AS ok FROM community_threads WHERE id = ?', [threadId]); // 存在性校验
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
  const existing = await one(c.env.MIM_DB, 'SELECT 1 AS ok FROM community_thread_likes WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 已赞记录
  if (!existing) return c.json({ liked: false }); // 幂等：未赞取消不产生负计数
  await exec(c.env.MIM_DB, 'DELETE FROM community_thread_likes WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 删关系
  await exec(c.env.MIM_DB, 'UPDATE community_threads SET likes = MAX(0, likes - 1) WHERE id = ?', [threadId]); // 计数 -1，下限 0
  return c.json({ liked: false }); // 响应键名照 Node 版
});

// ===== 五、收藏 =====

/** POST /community/favorites/:threadId：收藏（已藏则幂等保持） */
communityWriteRouter.post('/community/favorites/:threadId', async (c) => {
  const user = requireUser(c); // 登录态
  const threadId = c.req.param('threadId'); // 帖子主键
  const thread = await one<{ author_id: string | null; title: string }>(
    c.env.MIM_DB,
    "SELECT author_id, title FROM community_threads WHERE id = ? AND status = 'published'",
    [threadId],
  ); // 仅已发布帖可收藏
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
  const existing = await one(c.env.MIM_DB, 'SELECT 1 AS ok FROM community_favorites WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 已藏记录
  if (existing) return c.json({ favorited: true }); // 幂等：重复收藏不重复落库
  await exec(c.env.MIM_DB, 'INSERT INTO community_favorites (thread_id, user_id, created_at) VALUES (?, ?, ?)', [threadId, user.id, now()]); // 落收藏关系
  await notify(c.env.MIM_DB, { userId: thread.author_id, kind: 'favorite', threadId, actorId: user.id, content: thread.title }); // 通知楼主
  return c.json({ favorited: true }); // 响应键名照 Node 版
});

/** DELETE /community/favorites/:threadId：取消收藏（未藏则幂等保持） */
communityWriteRouter.delete('/community/favorites/:threadId', async (c) => {
  const user = requireUser(c); // 登录态
  const threadId = c.req.param('threadId'); // 帖子主键
  const thread = await one(c.env.MIM_DB, "SELECT 1 AS ok FROM community_threads WHERE id = ? AND status = 'published'", [threadId]); // 存在性 + 发布态校验
  if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
  const existing = await one(c.env.MIM_DB, 'SELECT 1 AS ok FROM community_favorites WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 已藏记录
  if (!existing) return c.json({ favorited: false }); // 幂等：未藏取消不报错
  await exec(c.env.MIM_DB, 'DELETE FROM community_favorites WHERE thread_id = ? AND user_id = ?', [threadId, user.id]); // 删关系
  return c.json({ favorited: false }); // 响应键名照 Node 版
});

/** GET /community/favorites：我的收藏分页 */
communityWriteRouter.get('/community/favorites', async (c) => {
  const user = requireUser(c); // 私密读：必须登录
  const { limit, offset } = pagination(c); // 分页参数
  const totalRow = await one<{ n: number }>(
    c.env.MIM_DB,
    "SELECT COUNT(*) AS n FROM community_favorites f JOIN community_threads t ON t.id = f.thread_id WHERE f.user_id = ? AND t.status = 'published'",
    [user.id],
  ); // 收藏总数
  const items = await many(
    c.env.MIM_DB,
    `SELECT t.id, t.title, t.summary, t.kind, t.cover_url, t.price_cents, t.views, t.likes, t.reply_count,
            b.slug AS board_slug, b.name AS board_name, f.created_at AS favorited_at
       FROM community_favorites f JOIN community_threads t ON t.id = f.thread_id JOIN community_boards b ON b.id = t.board_id
      WHERE f.user_id = ? AND t.status = 'published' ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
    [user.id, limit, offset],
  ); // 收藏列表（按收藏时间倒序）
  return c.json({ items, total: totalRow?.n ?? 0, offset, limit }); // 分页结构与 Node 版一致
});

// ===== 六、通知 =====

/** GET /community/notifications：通知分页 + 未读数 */
communityWriteRouter.get('/community/notifications', async (c) => {
  const user = requireUser(c); // 私密读：必须登录
  const { limit, offset } = pagination(c); // 分页参数
  const unreadOnly = String(c.req.query('unread') ?? '') === '1'; // 只看未读
  const where = unreadOnly ? 'n.user_id = ? AND n.read_at IS NULL' : 'n.user_id = ?'; // 条件拼接
  const totalRow = await one<{ n: number }>(c.env.MIM_DB, `SELECT COUNT(*) AS n FROM community_notifications n WHERE ${where}`, [user.id]); // 命中条件总数
  const unreadRow = await one<{ n: number }>(c.env.MIM_DB, 'SELECT COUNT(*) AS n FROM community_notifications WHERE user_id = ? AND read_at IS NULL', [user.id]); // 全量未读数
  const items = await many(
    c.env.MIM_DB,
    `SELECT n.id, n.kind, n.thread_id, n.post_id, n.actor_id, n.content, n.read_at, n.created_at,
            u.display_name AS actor_name, t.title AS thread_title
       FROM community_notifications n
       LEFT JOIN users u ON u.id = n.actor_id
       LEFT JOIN community_threads t ON t.id = n.thread_id
      WHERE ${where} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
    [user.id, limit, offset],
  ); // 通知列表（按时间倒序）
  return c.json({ items, total: totalRow?.n ?? 0, offset, limit, unread: unreadRow?.n ?? 0 }); // 响应键名照 Node 版
});

/** POST /community/notifications/read：全部或按 id 标记已读 */
communityWriteRouter.post('/community/notifications/read', async (c) => {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c).catch(() => ({} as Record<string, unknown>)); // 允许空体（全部已读）
  const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((x) => String(x)).filter((x) => x.length > 0 && x.length <= 80) : []; // 指定通知 id 列表
  const ts = now(); // 已读时间
  if (ids.length > 0) {
    if (ids.length > 100) throw new AppError('VALIDATION_FAILED', '单次最多标记 100 条通知', { reason: 'TOO_MANY_IDS' }); // 批量上限
    for (const id of ids) {
      await exec(c.env.MIM_DB, 'UPDATE community_notifications SET read_at = ? WHERE user_id = ? AND id = ?', [ts, user.id, id]); // 逐条标已读（仅本人通知）
    }
  } else {
    await exec(c.env.MIM_DB, 'UPDATE community_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [ts, user.id]); // 全部未读转已读
  }
  const unreadRow = await one<{ n: number }>(c.env.MIM_DB, 'SELECT COUNT(*) AS n FROM community_notifications WHERE user_id = ? AND read_at IS NULL', [user.id]); // 回传剩余未读
  return c.json({ ok: true, unread: unreadRow?.n ?? 0 }); // 响应键名照 Node 版
});

// ===== 七、举报 =====

/** 举报原因枚举，与 Node 版 community/reports 口径一致 */
const REPORT_REASONS = ['spam', 'abuse', 'illegal', 'porn', 'other'] as const;

/** 提交举报落库（线程 / 回复）；同一举报人对同一 open 举报幂等返回 */
async function postReport(c: Context<AppEnv>): Promise<Response> {
  const user = requireUser(c); // 登录态
  const body = await bodyOf(c); // 请求体
  const targetType = String(body.target_type ?? ''); // 对象类型
  const targetId = String(body.target_id ?? '').trim(); // 对象主键
  const reason = String(body.reason ?? ''); // 举报原因
  const detail = String(body.detail ?? '').trim(); // 补充说明（可选）
  if (targetType !== 'thread' && targetType !== 'post') throw new AppError('VALIDATION_FAILED', '举报对象类型必须是 thread 或 post', { field: 'target_type' }); // 类型校验
  if (!targetId || targetId.length > 80) throw new AppError('VALIDATION_FAILED', '举报对象标识不能为空', { field: 'target_id' }); // 对象标识校验
  if (!REPORT_REASONS.includes(reason as (typeof REPORT_REASONS)[number])) throw new AppError('VALIDATION_FAILED', '举报原因不合法', { field: 'reason' }); // 原因枚举
  if (detail.length > 500) throw new AppError('VALIDATION_FAILED', '补充说明不能超过 500 字', { field: 'detail' }); // 说明长度

  let threadId: string | null = null; // 归属帖子
  if (targetType === 'thread') { // 被举报对象为帖子时按帖子本身归属
    const thread = await one<{ id: string }>(c.env.MIM_DB, 'SELECT id FROM community_threads WHERE id = ?', [targetId]); // 校验帖子存在
    if (!thread) throw new AppError('NOT_FOUND', '帖子不存在'); // 404
    threadId = targetId; // 帖子即归属
  } else {
    const post = await one<{ thread_id: string }>(c.env.MIM_DB, 'SELECT thread_id FROM community_posts WHERE id = ? AND deleted_at IS NULL', [targetId]); // 校验回复存在
    if (!post) throw new AppError('NOT_FOUND', '回复不存在'); // 404
    threadId = post.thread_id; // 回复归属到帖子
  }

  const thread = await one<{ board_id: string; title: string; author_id: string | null }>(
    c.env.MIM_DB,
    'SELECT board_id, title, author_id FROM community_threads WHERE id = ?',
    [threadId],
  ); // 取板块以路由给版主
  if (!thread) throw new AppError('NOT_FOUND', '举报目标不存在'); // 兜底 404

  const duplicate = await one(
    c.env.MIM_DB,
    "SELECT 1 AS ok FROM community_reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'",
    [user.id, targetType, targetId],
  ); // 同一未处理举报不重复入队
  if (duplicate) return c.json({ ok: true, duplicate: true }); // 幂等返回，不重复落库

  const reportId = `report-${uuidv7()}`; // 举报主键
  await exec(
    c.env.MIM_DB,
    `INSERT INTO community_reports (id, reporter_id, target_type, target_id, thread_id, board_id, reason, detail, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    [reportId, user.id, targetType, targetId, threadId, thread.board_id, reason, detail, now()],
  ); // 落举报单
  const board = await one<{ moderator_id: string | null; created_by: string | null }>(
    c.env.MIM_DB,
    'SELECT moderator_id, created_by FROM community_boards WHERE id = ?',
    [thread.board_id],
  ); // 取板块管理者
  await notify(c.env.MIM_DB, { userId: board?.moderator_id ?? board?.created_by ?? null, kind: 'report', threadId, actorId: user.id, content: `收到举报：${thread.title}` }); // 通知版主

  return c.json({ ok: true, id: reportId }, 201); // 与 Node 版 201 响应一致
}
communityWriteRouter.post('/security/reports', postReport); // 任务口径路径
communityWriteRouter.post('/community/reports', postReport); // Node / 前端兼容别名
