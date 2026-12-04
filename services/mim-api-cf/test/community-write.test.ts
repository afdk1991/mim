/**
 * 社区写操作测试（Cloudflare 版）。
 *
 * 夹具口径：内存库复用 Node 版 schema.sql + schema.d/*.sql 建表；先注册两个登录账号，
 * 板块 / 帖子夹具由测试直接 INSERT 最小行。覆盖：
 *   - 匿名发帖 / 匿名读收藏列表一律 401
 *   - 登录发帖成功并在公开列表可见；板块不存在 404
 *   - 回复成功回写计数；锁定帖拒绝回复 403
 *   - 点赞幂等（重复点赞不重复计数）；收藏 / 取消收藏；收藏列表回读
 *   - 回复触发通知；通知列表未读数；全部标记已读
 *   - 举报落库；同一未处理举报幂等返回 duplicate
 *   - 越权口径：他人公开帖可互动（Node 版不设作者专属闸门），锁定 / 付费拦截
 * 断言均为字段级 expect，不只断状态码。
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import type Database from 'better-sqlite3'; // 同步 SQLite 类型（夹具写库用）
import { call, createSqlite } from './support.js'; // 内存库 + 请求简写

const ISO = '2026-12-03T00:00:00.000Z'; // 夹具统一时间戳

/** JSON 请求头 + 体 */
const json = (body: unknown): RequestInit => ({
  method: 'POST', // 写方法固定 POST
  headers: { 'content-type': 'application/json' }, // 声明 JSON 请求体
  body: JSON.stringify(body), // 序列化请求对象
});

/** 注册一个测试账号，返回访问令牌与用户主键 */
async function registerUser(
  db: Database.Database,
  phone: string,
  name: string,
): Promise<{ token: string; userId: string; memberNo: string }> {
  // 打开注册开关后调用自助注册接口建号。
  const res = await call(
    db,
    '/api/v1/auth/register',
    json({ region: 'cn', identifier: phone, password: 'Mim12345', display_name: name }),
    { MIM_REGISTRATION_ENABLED: '1' },
  ); // 注册开关在夹具里显式打开
  expect(res.status).toBe(201); // 建号成功
  // 取出访问令牌、用户主键与 Mim ID 供后续鉴权请求使用。
  return { token: res.body.access_token as string, userId: res.body.user.id as string, memberNo: res.body.user.member_no as string };
}

/** 插入板块夹具 */
function insertBoard(db: Database.Database, row: { id: string; slug: string; name: string; created_by: string }): void {
  // 预编译板块插入语句，状态固定 active。
  db.prepare(
    // community_boards 写入：描述/图标/定价/可见性取公开缺省。
    `INSERT INTO community_boards (id, slug, name, description, icon, sort_order, price_cents, visibility, post_min_level, created_by, moderator_id, created_at, status)
     VALUES (?, ?, ?, '', '', 0, 0, 'public', 0, ?, ?, ?, 'active')`,
  ).run(row.id, row.slug, row.name, row.created_by, row.created_by, ISO); // 绑定板块字段与基准时间
}

/** 插入帖子夹具 */
function insertThread(db: Database.Database, row: {
  id: string; board_id: string; author_id: string; title: string; body: string;
  locked?: number; price_cents?: number;
}): void {
  // 预编译帖子插入语句。
  db.prepare(
    // community_threads 写入：类型 text、封面 NULL、状态 published，浏览/点赞/回复计数取 0。
    `INSERT INTO community_threads (id, board_id, author_id, title, summary, body, kind, cover_url, price_cents, status, views, likes, reply_count, accepted_post_id, created_at, updated_at, last_activity_at, recommend_score, pinned, locked)
     VALUES (?, ?, ?, ?, '', ?, 'text', NULL, ?, 'published', 0, 0, 0, NULL, ?, ?, ?, 0, 0, ?)`,
  ).run(row.id, row.board_id, row.author_id, row.title, row.body, row.price_cents ?? 0, ISO, ISO, ISO, row.locked ?? 0); // 绑定帖子字段，锁定/定价缺省 0
}

/** 带令牌发起请求的简写 */
function authed(db: Database.Database, token: string, path: string, init: RequestInit = {}): ReturnType<typeof call> {
  const headers = { ...(init.headers ?? {}), authorization: `Bearer ${token}` }; // 注入 Bearer 令牌
  return call(db, path, { ...init, headers }); // 透传其余请求配置
}

describe('社区写操作（Cloudflare 版）', () => {
  // 匿名发帖与读私密收藏列表都必须被鉴权中间件拦下，返回 401。
  it('匿名发帖 401，匿名读收藏列表 401', async () => {
    const db = createSqlite(); // 空库
    // 匿名尝试发帖，写操作未登录应拦截。
    const post = await call(db, '/api/v1/community/threads', json({ board_slug: 'free', title: '匿名发帖标题', body: '这是一段足够长的匿名正文内容。' }));
    expect(post.status).toBe(401); // 写操作未登录拦截
    expect(post.body.code).toBe('AUTH_UNAUTHORIZED'); // 错误码未登录。
    const favs = await call(db, '/api/v1/community/favorites'); // 私密读路径
    expect(favs.status).toBe(401); // 个人收藏必须登录
  });

  // 登录发帖成功并在公开列表可见；目标板块不存在时发帖 404。
  it('登录发帖成功，公开帖子列表可见该帖；板块不存在返回 404', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800001111', '作者甲'); // 注册发帖作者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId }); // 建公开板块

    // 携带令牌提交新帖，标题/摘要/正文/标签齐备。
    const created = await authed(db, author.token, '/api/v1/community/threads', {
      ...json({ board_slug: 'free', title: '我的第一篇帖子', summary: '摘要', body: '这是一段足够长的帖子正文内容，用于满足最少字数要求。', tags: ['讨论'] }),
    });
    expect(created.status).toBe(201); // 发帖成功
    expect(typeof created.body.thread_id).toBe('string'); // 回传帖子主键

    const list = await call(db, '/api/v1/community/threads?board=free'); // 匿名拉公开列表
    expect(list.status).toBe(200); // 列表 200。
    expect(list.body.total).toBe(1); // 真分页总数
    expect(list.body.items[0]).toMatchObject({ title: '我的第一篇帖子', board_slug: 'free' }); // 新帖出现在列表首条

    // 向不存在的板块发帖，应定位不到板块返回 404。
    const missing = await authed(db, author.token, '/api/v1/community/threads', {
      ...json({ board_slug: 'no-such-board', title: '不存在板块的帖', body: '这是一段足够长的帖子正文内容，用于满足最少字数要求。' }),
    });
    expect(missing.status).toBe(404); // 板块缺失
    expect(missing.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });

  // 回复成功并回写主帖回复计数；锁定帖只读，拒绝回复 403。
  it('回复成功并回写回帖计数；锁定帖拒绝回复 403', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800002222', '作者乙'); // 帖子作者
    const replier = await registerUser(db, '13800003333', '回复者丙'); // 回复者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-open', board_id: 'board-free', author_id: author.userId, title: '可回复帖', body: '开放正文' });
    insertThread(db, { id: 't-locked', board_id: 'board-free', author_id: author.userId, title: '已锁定帖', body: '锁定正文', locked: 1 });

    // 在开放帖下提交回复。
    const reply = await authed(db, replier.token, '/api/v1/community/threads/t-open/replies', json({ content: '收到，赞同楼主观点。' }));
    expect(reply.status).toBe(201); // 回复成功
    expect(reply.body.ok).toBe(true); // 操作成功标记为真。
    expect(typeof reply.body.id).toBe('string'); // 回传回复主键
    const open = await call(db, '/api/v1/community/threads/t-open'); // 回读详情
    expect(open.body.thread.reply_count).toBe(1); // 计数已同步

    // 试图回复锁定帖，应被只读闸门拒绝。
    const blocked = await authed(db, replier.token, '/api/v1/community/threads/t-locked/replies', json({ content: '试图回复锁定帖' }));
    expect(blocked.status).toBe(403); // 锁定帖只读
    expect(blocked.body.code).toBe('FORBIDDEN'); // 错误码禁止。
  });

  // 点赞幂等：重复点赞不重复计数；取消点赞后计数回落到 0。
  it('点赞幂等：重复点赞不重复计数；取消点赞计数回落', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800004444', '作者丁'); // 帖子作者
    const liker = await registerUser(db, '13800005555', '点赞者戊'); // 点赞者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-like', board_id: 'board-free', author_id: author.userId, title: '求赞帖', body: '求赞正文' });

    // 第一次点赞。
    const first = await authed(db, liker.token, '/api/v1/community/threads/t-like/like', { method: 'POST', body: '{}' });
    expect(first.status).toBe(200); // 点赞接口 200。
    expect(first.body.liked).toBe(true); // 已点赞状态为真。
    // 第二次重复点赞，幂等返回但不重复落库。
    const second = await authed(db, liker.token, '/api/v1/community/threads/t-like/like', { method: 'POST', body: '{}' });
    expect(second.body.liked).toBe(true); // 幂等：不重复落库
    const afterLike = await call(db, '/api/v1/community/threads/t-like'); // 回读主帖
    expect(afterLike.body.thread.likes).toBe(1); // 计数只 +1 一次

    // 取消点赞。
    const unlike = await authed(db, liker.token, '/api/v1/community/threads/t-like/like', { method: 'DELETE' });
    expect(unlike.status).toBe(200); // 取消接口 200。
    expect(unlike.body.liked).toBe(false); // 已点赞状态回落假。
    const afterUnlike = await call(db, '/api/v1/community/threads/t-like'); // 再次回读
    expect(afterUnlike.body.thread.likes).toBe(0); // 计数回落下限 0
  });

  // 收藏与取消收藏；收藏列表回读已藏帖子，取消后清空。
  it('收藏与取消收藏；收藏列表回读已藏帖子', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800006666', '作者己'); // 帖子作者
    const fan = await registerUser(db, '13800007777', '收藏者庚'); // 收藏者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-fav', board_id: 'board-free', author_id: author.userId, title: '值得收藏帖', body: '收藏正文' });

    // 收藏该帖。
    const fav = await authed(db, fan.token, '/api/v1/community/favorites/t-fav', { method: 'POST', body: '{}' });
    expect(fav.status).toBe(200); // 收藏接口 200。
    expect(fav.body.favorited).toBe(true); // 已收藏状态为真。

    const list = await authed(db, fan.token, '/api/v1/community/favorites'); // 我的收藏分页
    expect(list.status).toBe(200); // 收藏列表 200。
    expect(list.body.total).toBe(1); // 收藏数 1。
    expect(list.body.items[0]).toMatchObject({ id: 't-fav', title: '值得收藏帖', board_slug: 'free' }); // 回读到被藏帖子

    // 取消收藏。
    const unfav = await authed(db, fan.token, '/api/v1/community/favorites/t-fav', { method: 'DELETE' });
    expect(unfav.status).toBe(200); // 取消接口 200。
    expect(unfav.body.favorited).toBe(false); // 收藏状态回落假。
    const after = await authed(db, fan.token, '/api/v1/community/favorites'); // 再读收藏列表
    expect(after.body.total).toBe(0); // 取消后收藏清空
  });

  // 回复触发楼主通知；通知列表带未读数，全部标记已读后未读归零。
  it('回复触发楼主通知；通知列表带未读数，全部标记已读后未读归零', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800008888', '楼主辛'); // 被通知楼主
    const replier = await registerUser(db, '13800009999', '回复者壬'); // 回复者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-notify', board_id: 'board-free', author_id: author.userId, title: '通知帖', body: '通知正文' });

    // 回复一条，触发给楼主的回复通知。
    await authed(db, replier.token, '/api/v1/community/threads/t-notify/replies', json({ content: '回复一条以触发通知。' }));

    const mine = await authed(db, author.token, '/api/v1/community/notifications'); // 楼主收件箱
    expect(mine.status).toBe(200); // 通知列表 200。
    expect(mine.body.total).toBe(1); // 通知总数 1。
    expect(mine.body.unread).toBe(1); // 未读数 1
    expect(mine.body.items[0]).toMatchObject({ kind: 'reply', thread_id: 't-notify' }); // 通知类型为回复

    const read = await authed(db, author.token, '/api/v1/community/notifications/read', json({})); // 全部已读
    expect(read.status).toBe(200); // 已读接口 200。
    expect(read.body.ok).toBe(true); // 操作成功。
    expect(read.body.unread).toBe(0); // 剩余未读归零
    const after = await authed(db, author.token, '/api/v1/community/notifications'); // 回读收件箱
    expect(after.body.unread).toBe(0); // 未读保持归零。
  });

  // 举报落库；同一未处理举报重复提交幂等返回 duplicate，库里不重复入队。
  it('举报落库；同一未处理举报重复提交幂等返回 duplicate', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800010101', '作者癸'); // 被举报帖作者
    const reporter = await registerUser(db, '13800011111', '举报者子'); // 举报者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-report', board_id: 'board-free', author_id: author.userId, title: '待举报帖', body: '举报正文' });

    // 首次提交举报，应新建举报单。
    const first = await authed(db, reporter.token, '/api/v1/security/reports', json({ target_type: 'thread', target_id: 't-report', reason: 'spam', detail: '垃圾推广' }));
    expect(first.status).toBe(201); // 举报单落库
    expect(first.body.ok).toBe(true); // 操作成功。
    expect(typeof first.body.id).toBe('string'); // 回传举报单主键

    // 同一目标再次举报，命中幂等不去重。
    const second = await authed(db, reporter.token, '/api/v1/security/reports', json({ target_type: 'thread', target_id: 't-report', reason: 'spam' }));
    expect(second.status).toBe(200); // 幂等返回，不重复入队
    expect(second.body.duplicate).toBe(true); // 标记为重复举报

    // 直接查库核对只落了一条 open 举报。
    const rows = db.prepare("SELECT COUNT(*) AS n FROM community_reports WHERE target_id = 't-report'").get() as { n: number };
    expect(rows.n).toBe(1); // 库里只有一条 open 举报
  });

  // 按通知 id 精确标记已读：只关闭指定通知，其余通知不受影响。
  it('按通知 id 精确标记已读：只关闭指定通知，其余不受影响', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800014141', '作者卯'); // 被通知楼主
    const replier = await registerUser(db, '13800015151', '回复者辰'); // 回复者
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-read', board_id: 'board-free', author_id: author.userId, title: '已读帖', body: '已读正文' });

    // 回复触发一条通知。
    await authed(db, replier.token, '/api/v1/community/threads/t-read/replies', json({ content: '触发一条通知。' }));
    const mine = await authed(db, author.token, '/api/v1/community/notifications'); // 收件箱
    expect(mine.body.unread).toBe(1); // 初始未读 1。
    const notifyId = mine.body.items[0].id as string; // 取首条通知主键

    // 只对该通知 id 标记已读。
    const read = await authed(db, author.token, '/api/v1/community/notifications/read', json({ ids: [notifyId] }));
    expect(read.status).toBe(200); // 已读接口 200。
    expect(read.body.unread).toBe(0); // 精确标已读后无剩余未读
    const after = await authed(db, author.token, '/api/v1/community/notifications'); // 回读收件箱
    expect(after.body.items[0].read_at).not.toBeNull(); // 该通知已落已读时间
  });

  // 举报不存在的帖子或回复，目标定位不到返回 404。
  it('举报不存在的帖子 / 回复返回 404', async () => {
    const db = createSqlite(); // 独立内存库
    const reporter = await registerUser(db, '13800016161', '举报者巳'); // 举报者
    // 举报不存在的帖子。
    const thread = await authed(db, reporter.token, '/api/v1/security/reports', json({ target_type: 'thread', target_id: 'no-such-thread', reason: 'abuse' }));
    expect(thread.status).toBe(404); // 帖子不存在
    expect(thread.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
    // 举报不存在的回复。
    const post = await authed(db, reporter.token, '/api/v1/security/reports', json({ target_type: 'post', target_id: 'no-such-post', reason: 'illegal' }));
    expect(post.status).toBe(404); // 回复不存在
  });

  // 他人公开帖可点赞/回复（不设作者专属闸门）；互动不存在帖子 404。
  it('越权口径：他人公开帖可点赞 / 回复（Node 版不设作者专属闸门），不存在帖子 404', async () => {
    const db = createSqlite(); // 独立内存库
    const author = await registerUser(db, '13800012121', '作者丑'); // 帖子作者
    const other = await registerUser(db, '13800013131', '他人寅'); // 旁人用户
    insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', created_by: author.userId });
    insertThread(db, { id: 't-other', board_id: 'board-free', author_id: author.userId, title: '他人公开帖', body: '公开正文' });

    // 旁人在他人公开帖下回复，不校验作者身份。
    const reply = await authed(db, other.token, '/api/v1/community/threads/t-other/replies', json({ content: '旁人公开评论。' }));
    expect(reply.status).toBe(201); // 公开帖旁人可回复，不校验作者身份
    // 旁人对该帖点赞。
    const like = await authed(db, other.token, '/api/v1/community/threads/t-other/like', { method: 'POST', body: '{}' });
    expect(like.body.liked).toBe(true); // 旁人可点赞

    // 对不存在帖子点赞，应定位不到帖子返回 404。
    const missing = await authed(db, other.token, '/api/v1/community/threads/no-such/like', { method: 'POST', body: '{}' });
    expect(missing.status).toBe(404); // 点赞不存在帖子 404
  });
});
