/**
 * 社区域公开只读接口测试（Cloudflare 版）。
 *
 * 夹具口径：内存库复用 Node 版 schema.sql + schema.d/*.sql 建表；测试自行 INSERT 最小夹具。
 * 覆盖：
 *   - boards 列表形状（匿名个人化字段回落 0/false）
 *   - threads 列表分页与字段形状
 *   - thread 详情付费墙（未登录 locked 且 body 空、媒体 / 回复 / 附件不下发）
 *   - gallery 锁定项 url / poster_url 为空
 *   - circles 列表投影形状
 *   - assets 列表 / 详情付费墙
 *   - vip/plans、shop/products 公开目录形状
 *   - 404 分支（板块 / 帖子 / 资产 / 圈子）
 * 断言均为字段级 expect，不只断状态码。
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import type Database from 'better-sqlite3'; // 同步 SQLite 类型（夹具写库用）
import { call, createSqlite } from './support.js'; // 测试支撑：内存库 + 请求简写

const ISO = '2026-11-01T00:00:00.000Z'; // 夹具统一时间戳

/** 插入用户（匿名夹具，region/created_at 为必填） */
function insertUser(db: Database.Database, id: string, memberNo: string, name: string): void {
  // 预编译用户插入语句，区域固定 global、状态 active。
  db.prepare(
    // users 表写入：locale/timezone 取夹具缺省，is_guest 置 0。
    `INSERT INTO users (id, member_no, region, status, display_name, locale, timezone, is_guest, created_at, updated_at)
     VALUES (?, ?, 'global', 'active', ?, 'zh-CN', 'Asia/Shanghai', 0, ?, ?)`,
  ).run(id, memberNo, name, ISO, ISO); // 绑定用户标识、昵称与基准时间
}

/** 插入板块 */
function insertBoard(db: Database.Database, row: {
  id: string; slug: string; name: string; price_cents: number;
  visibility: 'public' | 'followers'; status: string; created_by: string | null;
}): void {
  // 预编译板块插入语句。
  db.prepare(
    // community_boards 写入：描述/图标留空，排序与最低等级取缺省。
    `INSERT INTO community_boards (id, slug, name, description, icon, sort_order, price_cents, visibility, post_min_level, created_by, moderator_id, created_at, status)
     VALUES (?, ?, ?, '', '', 0, ?, ?, 0, ?, ?, ?, ?)`,
  ).run(row.id, row.slug, row.name, row.price_cents, row.visibility, row.created_by, row.created_by, ISO, row.status); // 绑定板块字段与基准时间
}

/** 插入帖子 */
function insertThread(db: Database.Database, row: {
  id: string; board_id: string; author_id: string | null; title: string; summary: string; body: string;
  kind: string; price_cents: number; views: number; likes: number; reply_count: number; created_at: string;
}): void {
  // 预编译帖子插入语句。
  db.prepare(
    // community_threads 写入：状态 published，封面/采纳回复留空，推荐分/置顶/锁定取缺省。
    `INSERT INTO community_threads (id, board_id, author_id, title, summary, body, kind, cover_url, price_cents, status, views, likes, reply_count, accepted_post_id, created_at, updated_at, last_activity_at, recommend_score, pinned, locked)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'published', ?, ?, ?, NULL, ?, ?, ?, 0, 0, 0)`,
  ).run(row.id, row.board_id, row.author_id, row.title, row.summary, row.body, row.kind, row.price_cents, row.views, row.likes, row.reply_count, row.created_at, row.created_at, row.created_at); // 绑定帖子字段与三个时间戳
}

/** 插入回复 */
function insertPost(db: Database.Database, id: string, threadId: string, authorId: string | null, content: string): void {
  // community_posts 写入：parent_id 留空（楼中楼夹具不涉及）。
  db.prepare('INSERT INTO community_posts (id, thread_id, author_id, parent_id, content, created_at) VALUES (?, ?, ?, NULL, ?, ?)')
    .run(id, threadId, authorId, content, ISO); // 绑定回复内容与基准时间
}

/** 插入帖内媒体 */
function insertMedia(db: Database.Database, id: string, threadId: string, kind: 'image' | 'video', url: string, posterUrl: string | null): void {
  // 预编译帖内媒体插入语句。
  db.prepare(
    // 媒体表写入：mime/大小/时长/宽高取夹具缺省 0。
    `INSERT INTO community_thread_media (id, thread_id, kind, url, poster_url, sort_order, created_at, mime, size_bytes, duration_seconds, width, height)
     VALUES (?, ?, ?, ?, ?, 0, ?, 'image/jpeg', 0, 0, 0, 0)`,
  ).run(id, threadId, kind, url, posterUrl, ISO); // 绑定媒体地址、封面与基准时间
}

/** 插入圈子 */
function insertCircle(db: Database.Database, row: {
  id: string; slug: string; name: string; owner_id: string; visibility: 'public' | 'private';
}): void {
  // 预编译圈子插入语句。
  db.prepare(
    // circles 写入：简介/封面取缺省，加入方式 open，成员上限与分类取夹具值。
    `INSERT INTO circles (id, slug, name, intro, cover_url, owner_id, visibility, join_mode, member_limit, category, status, invite_code, created_at)
     VALUES (?, ?, ?, '圈子简介', NULL, ?, ?, 'open', 0, '兴趣', 'active', NULL, ?)`,
  ).run(row.id, row.slug, row.name, row.owner_id, row.visibility, ISO); // 绑定圈子字段与基准时间
}

/** 插入圈子成员 */
function insertCircleMember(db: Database.Database, circleId: string, userId: string, role: 'owner' | 'admin' | 'member', status: 'pending' | 'active' | 'left'): void {
  // circle_members 写入：记录成员在圈子内的角色与入群状态。
  db.prepare('INSERT INTO circle_members (circle_id, user_id, role, status, joined_at) VALUES (?, ?, ?, ?, ?)')
    .run(circleId, userId, role, status, ISO); // 绑定成员关系与加入时间
}

/** 插入付费资产 */
function insertAsset(db: Database.Database, row: {
  id: string; code: string; kind: string; title: string; summary: string; body: string;
  file_url: string | null; price_cents: number; vip_free: number;
}): void {
  // 预编译付费资产插入语句。
  db.prepare(
    // paid_assets 写入：封面留空，media_json 空数组，状态 published，浏览/销量取 0。
    `INSERT INTO paid_assets (id, code, kind, title, summary, body, cover_url, file_url, media_json, price_cents, vip_free, author_id, status, views, sales, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, '[]', ?, ?, NULL, 'published', 0, 0, ?, ?)`,
  ).run(row.id, row.code, row.kind, row.title, row.summary, row.body, row.file_url, row.price_cents, row.vip_free, ISO, ISO); // 绑定资产字段与基准时间
}

/** 插入 VIP 套餐 */
function insertPlan(db: Database.Database, id: string, code: string, name: string, level: number, priceCents: number, perks: string): void {
  // vip_plans 写入：时长 30 天、排序 0、上架 1。
  db.prepare('INSERT INTO vip_plans (id, code, name, level, price_cents, duration_days, perks, sort_order, active) VALUES (?, ?, ?, ?, ?, 30, ?, 0, 1)')
    .run(id, code, name, level, priceCents, perks); // 绑定套餐编码、等级、价格与权益 JSON
}

/** 插入商城商品 */
function insertProduct(db: Database.Database, id: string, code: string, name: string, kind: string, priceCents: number, stock: number): void {
  // shop_products 写入：摘要/发货说明留空，封面 NULL，状态 active。
  db.prepare('INSERT INTO shop_products (id, code, name, summary, kind, price_cents, cover_url, stock, delivery_note, status, sort_order, created_at) VALUES (?, ?, ?, \'\', ?, ?, NULL, ?, \'\', \'active\', 0, ?)')
    .run(id, code, name, kind, priceCents, stock, ISO); // 绑定商品字段、库存与基准时间
}

/** 清掉 schema 种子行，避免公开态种子数据干扰列表长度 / 总数断言（按外键逆序删除） */
function seedMinimal(db: Database.Database): void {
  db.prepare('DELETE FROM community_thread_media').run(); // 先删依赖媒体
  db.prepare('DELETE FROM community_posts').run(); // 再删回复
  db.prepare('DELETE FROM community_threads').run(); // 再删帖子
  db.prepare('DELETE FROM community_boards').run(); // 再删板块
  db.prepare('DELETE FROM circle_notices').run(); // 清理圈子公告
  db.prepare('DELETE FROM circle_posts').run(); // 清理圈子帖子
  db.prepare('DELETE FROM circle_members').run(); // 清理圈子成员
  db.prepare('DELETE FROM circles').run(); // 最后删圈子
  db.prepare('DELETE FROM paid_assets').run(); // 清理付费资产
  db.prepare('DELETE FROM vip_plans').run(); // 清理 VIP 套餐
  db.prepare('DELETE FROM shop_products').run(); // 清理商城商品
  db.prepare('DELETE FROM users').run(); // 最后清理用户

  insertUser(db, 'u-author', '10001', '作者甲'); // 作者账号作为帖子与圈子归属

  // 免费公开板块 + 三条分页帖
  insertBoard(db, { id: 'board-free', slug: 'free', name: '公开板块', price_cents: 0, visibility: 'public', status: 'active', created_by: 'u-author' });
  insertThread(db, { id: 't-1', board_id: 'board-free', author_id: 'u-author', title: '第一条帖子', summary: '摘要一', body: '公开正文一', kind: 'text', price_cents: 0, views: 10, likes: 1, reply_count: 0, created_at: '2026-11-01T00:00:00.000Z' });
  insertThread(db, { id: 't-2', board_id: 'board-free', author_id: 'u-author', title: '第二条帖子', summary: '摘要二', body: '公开正文二', kind: 'text', price_cents: 0, views: 20, likes: 2, reply_count: 0, created_at: '2026-11-02T00:00:00.000Z' });
  insertThread(db, { id: 't-3', board_id: 'board-free', author_id: 'u-author', title: '第三条帖子', summary: '摘要三', body: '公开正文三', kind: 'text', price_cents: 0, views: 30, likes: 3, reply_count: 1, created_at: '2026-11-03T00:00:00.000Z' });
  insertPost(db, 'p-1', 't-3', 'u-author', '一条回复'); // t-3 的唯一回复

  // 付费板块 + 付费帖（匿名未加入 / 未购买 → 锁定）
  insertBoard(db, { id: 'board-paid', slug: 'paid', name: '付费板块', price_cents: 999, visibility: 'public', status: 'active', created_by: 'u-author' });
  insertThread(db, { id: 't-locked', board_id: 'board-paid', author_id: 'u-author', title: '付费帖子', summary: '付费摘要', body: '付费正文不应下发', kind: 'text', price_cents: 1900, views: 5, likes: 0, reply_count: 2, created_at: ISO });
  insertMedia(db, 'm-locked', 't-locked', 'image', '/demo/locked.jpg', '/demo/locked-poster.jpg'); // 锁定帖媒体，匿名不可见
  insertPost(db, 'p-locked-1', 't-locked', 'u-author', '锁帖回复一');
  insertPost(db, 'p-locked-2', 't-locked', 'u-author', '锁帖回复二');

  // 免费帖媒体（应可见）
  insertMedia(db, 'm-open', 't-1', 'image', '/demo/open.jpg', null);

  // 圈子
  insertCircle(db, { id: 'circle-1', slug: 'circle-a', name: '兴趣圈', owner_id: 'u-author', visibility: 'public' });
  insertCircleMember(db, 'circle-1', 'u-author', 'owner', 'active'); // 圈主本人为活跃成员

  // 付费资产
  insertAsset(db, { id: 'asset-1', code: 'asset-paid', kind: 'article', title: '付费文章', summary: '资产摘要', body: '付费资产正文'.repeat(50), file_url: '/files/asset-a.zip', price_cents: 1900, vip_free: 0 });

  // 公开目录
  insertPlan(db, 'plan-1', 'month', '月度会员', 1, 3000, '["专属标识","阅读特权"]');
  insertProduct(db, 'prod-1', 'prod-a', '独立商品', 'virtual_auto', 500, 3);
}

describe('社区公开只读接口（Cloudflare 版）', () => {
  // 板块列表返回两条板块，匿名场景下加入/关注/版主等个人化字段回落 0。
  it('GET /community/boards 返回板块列表形状，匿名个人化字段回落 0/false', async () => {
    const db = createSqlite(); // 内存库
    seedMinimal(db); // 最小夹具
    const res = await call(db, '/api/v1/community/boards'); // 匿名 GET
    expect(res.status).toBe(200); // 列表 200。
    expect(res.body.boards).toHaveLength(2); // 两个板块。
    const free = res.body.boards.find((b: { slug: string }) => b.slug === 'free'); // 公开板块
    expect(free).toMatchObject({
      slug: 'free', // 别名
      name: '公开板块', // 名称
      price_cents: 0, // 定价
      visibility: 'public', // 可见性
      joined: 0, // 匿名未加入
      followed: 0, // 匿名未关注
      is_moderator: 0, // 匿名非版主
      thread_count: 3, // 已发布帖数
    });
  });

  // 帖子列表分页切片生效，回显总数/偏移/页大小/排序与 VIP 等级零值。
  it('GET /community/threads 分页生效并携带字段级形状', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const first = await call(db, '/api/v1/community/threads?board=free&limit=2'); // 第一页 2 条（限定免费板块）
    expect(first.status).toBe(200); // 第一页 200。
    expect(first.body.items).toHaveLength(2); // 第一页两条。
    expect(first.body.total).toBe(3); // 真分页总数
    expect(first.body.offset).toBe(0); // 首屏偏移 0。
    expect(first.body.limit).toBe(2); // 回显页大小 2。
    expect(first.body.sort).toBe('latest'); // 默认最新排序。
    expect(first.body.vip_level).toBe(0); // 匿名 VIP 等级零值。
    const item = first.body.items[0]; // 最新帖 t-3
    expect(item).toMatchObject({ id: 't-3', title: '第三条帖子', kind: 'text', price_cents: 0, views: 30, likes: 3, reply_count: 1, board_slug: 'free', board_name: '公开板块', locked: false });
    expect(Array.isArray(item.tags)).toBe(true); // 标签数组恒存在
    expect(item.tags).toEqual([]); // 无标签回落空数组

    const second = await call(db, '/api/v1/community/threads?board=free&limit=2&offset=2'); // 第二页 1 条
    expect(second.status).toBe(200); // 第二页 200。
    expect(second.body.items).toHaveLength(1); // 末页一条。
    expect(second.body.items[0].id).toBe('t-1'); // 末页为最早帖。
  });

  // 免费帖匿名解锁，正文/媒体可见，个人化标志回落 false。
  it('GET /community/threads/:id 免费帖解锁，付费墙字段按 Node 形状下发', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/community/threads/t-1'); // 匿名访问免费帖
    expect(res.status).toBe(200); // 详情 200。
    expect(res.body.unlocked).toBe(true); // 免费帖已解锁。
    expect(res.body.favorited).toBe(false); // 匿名未收藏。
    expect(res.body.liked).toBe(false); // 匿名未点赞。
    expect(res.body.thread).toMatchObject({
      id: 't-1', // 主键
      body: '公开正文一', // 正文可见
      locked: false, // 未锁定
      board_locked: false, // 板块未锁
      cover_url: '', // 无封面
      can_moderate: false, // 匿名不可管理
      can_edit: false, // 匿名不可编辑
      reply_locked: false, // 未关闭回复
      poll: null, // 无投票
    });
    expect(res.body.thread.media).toEqual([expect.objectContaining({ kind: 'image', url: '/demo/open.jpg' })]); // 免费媒体可见
    expect(res.body.posts_total).toBe(0); // 免费帖无回复
  });

  // 付费帖匿名未解锁：正文清空，媒体/回复/附件/分集/采纳回复/投票/封面一律不下发。
  it('GET /community/threads/:id 付费墙：匿名未解锁时 body 空、媒体 / 回复 / 附件不下发', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/community/threads/t-locked'); // 匿名访问付费帖
    expect(res.status).toBe(200); // 详情仍 200，但内容被裁剪。
    expect(res.body.unlocked).toBe(false); // 未解锁。
    expect(res.body.thread.locked).toBe(true); // 帖子锁定。
    expect(res.body.thread.body).toBe(''); // 正文清空
    expect(res.body.thread.media).toEqual([]); // 媒体不下发
    expect(res.body.thread.attachments).toEqual([]); // 附件不下发
    expect(res.body.thread.episodes).toEqual([]); // 分集不下发
    expect(res.body.thread.accepted_post).toBeNull(); // 采纳回复不下发
    expect(res.body.thread.poll).toBeNull(); // 投票不下发
    expect(res.body.thread.cover_url).toBe(''); // 封面不签发
    expect(res.body.posts).toEqual([]); // 回复楼不下发
    expect(res.body.posts_total).toBe(0); // 回复数不外泄
    expect(res.body.favorited).toBe(false); // 匿名未收藏。
    expect(res.body.liked).toBe(false); // 匿名未点赞。
  });

  // 图库锁定项地址与封面为空，可见项原样下发直链。
  it('GET /community/gallery/items 锁定项 url / poster_url 为空，可见项下发地址', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/community/gallery/items'); // 匿名媒体流
    expect(res.status).toBe(200); // 媒体流 200。
    expect(res.body.items).toHaveLength(2); // 两条媒体。
    const locked = res.body.items.find((m: { thread_id: string }) => m.thread_id === 't-locked'); // 锁定媒体
    expect(locked.locked).toBe(true); // 锁定标记为真。
    expect(locked.url).toBe(''); // 锁定项无地址
    expect(locked.poster_url).toBe(''); // 锁定项无封面
    const open = res.body.items.find((m: { thread_id: string }) => m.thread_id === 't-1'); // 可见媒体
    expect(open.locked).toBe(false); // 可见未锁定。
    expect(open.url).toBe('/demo/open.jpg'); // 可见项直链原样返回
    expect(typeof open.favorite_count).toBe('number'); // 收藏计数为数字。
    expect(open.favorited).toBe(false); // 匿名未收藏。
  });

  // 圈子列表投影：匿名未加入，i_am_member=false、my_role=null。
  it('GET /circles 返回圈子投影，匿名 i_am_member=false、my_role=null', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/circles'); // 匿名拉取圈子
    expect(res.status).toBe(200); // 圈子列表 200。
    expect(res.body.items).toHaveLength(1); // 一个圈子。
    expect(res.body.total).toBe(1); // 总数 1。
    expect(res.body.items[0]).toMatchObject({
      slug: 'circle-a', // 标识
      name: '兴趣圈', // 名称
      intro: '圈子简介', // 简介
      owner_id: 'u-author', // 圈主
      visibility: 'public', // 可见性
      join_mode: 'open', // 加入方式
      member_count: 1, // 活跃成员数
      i_am_member: false, // 匿名未加入
      my_role: null, // 匿名无角色
    });
  });

  // 资产列表不含正文；详情未解锁不下发文件地址与媒体，article 给 220 字以内试读段。
  it('GET /assets 列表与 /assets/:code 详情付费墙：未解锁不下发正文与文件地址', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const list = await call(db, '/api/v1/assets'); // 匿名资产列表
    expect(list.status).toBe(200); // 列表 200。
    expect(list.body.items).toHaveLength(1); // 一个资产。
    expect(list.body.items[0]).toMatchObject({
      code: 'asset-paid', // 编码
      kind: 'article', // 类型
      title: '付费文章', // 标题
      price_cents: 1900, // 定价
      vip_free: false, // 非 VIP 免费
      unlocked: false, // 匿名未解锁
    });
    expect(list.body.items[0].body).toBeUndefined(); // 列表项不含正文

    const detail = await call(db, '/api/v1/assets/asset-paid'); // 匿名资产详情
    expect(detail.status).toBe(200); // 详情 200。
    expect(detail.body.asset.unlocked).toBe(false); // 未解锁。
    expect(detail.body.asset.file_url).toBeNull(); // 未解锁不下发文件地址
    expect(detail.body.asset.media).toEqual([]); // 未解锁不下发媒体
    expect(typeof detail.body.asset.body).toBe('string'); // article 给试读段
    expect(detail.body.asset.body.length).toBeLessThanOrEqual(220); // 试读截断 220 字
  });

  // VIP 套餐与商城商品公开目录：perks/available 等派生字段形状正确。
  it('GET /vip/plans 与 /shop/products 公开目录形状正确', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const plans = await call(db, '/api/v1/vip/plans'); // 拉取套餐目录
    expect(plans.status).toBe(200); // 套餐 200。
    expect(plans.body.plans).toHaveLength(1); // 一个套餐。
    expect(plans.body.plans[0]).toMatchObject({ code: 'month', name: '月度会员', level: 1, price_cents: 3000 });
    expect(plans.body.plans[0].perks).toEqual(['专属标识', '阅读特权']); // perks JSON 解析为数组

    const products = await call(db, '/api/v1/shop/products'); // 拉取商品目录
    expect(products.status).toBe(200); // 商品 200。
    expect(products.body.products).toHaveLength(1); // 一个商品。
    expect(products.body.products[0]).toMatchObject({ code: 'prod-a', name: '独立商品', kind: 'virtual_auto', price_cents: 500, stock: 3 });
    expect(typeof products.body.products[0].available).toBe('number'); // 可售库存
  });

  // 概览接口回匿名零值钱包与全站统计快照。
  it('GET /community/overview 返回匿名零值钱包与统计快照', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/community/overview'); // 拉取概览
    expect(res.status).toBe(200); // 概览 200。
    expect(res.body.boards).toHaveLength(2); // 两个板块。
    expect(res.body.stats).toMatchObject({ threads: 4, views: 65, likes: 6 }); // 4 帖：10+20+30+5
    expect(res.body.wallet).toMatchObject({ user_id: '', balance_cents: 0, points: 0 }); // 匿名零值钱包
    expect(res.body.vip_level).toBe(0); // 匿名 VIP 等级零值。
    expect(res.body.vip).toBeNull(); // 无 VIP 信息。
    expect(res.body.user_level).toBe(1); // 用户等级缺省 1。
  });

  // 四类不存在资源（板块/帖子/资产/圈子）统一走 404 NOT_FOUND 兜底。
  it('404 分支：不存在的板块 / 帖子 / 资产 / 圈子均返回 NOT_FOUND', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const board = await call(db, '/api/v1/community/boards/no-such'); // 不存在板块
    expect(board.status).toBe(404); // 板块 404。
    expect(board.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。

    const thread = await call(db, '/api/v1/community/threads/no-such'); // 不存在帖子
    expect(thread.status).toBe(404); // 帖子 404。
    expect(thread.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。

    const asset = await call(db, '/api/v1/assets/no-such'); // 不存在资产
    expect(asset.status).toBe(404); // 资产 404。
    expect(asset.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。

    const circle = await call(db, '/api/v1/circles/no-such'); // 不存在圈子
    expect(circle.status).toBe(404); // 圈子 404。
    expect(circle.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });
});
