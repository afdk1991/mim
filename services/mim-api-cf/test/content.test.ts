/**
 * 内容域公开只读接口测试：公告 / 更新日志 / 推广计划 / 统一内容流。
 *
 * 夹具口径（与 Node 版路由可见性一致）：
 *   公告 3 条：published / draft / archived 各一；
 *   更新日志 2 条：published / draft 各一；
 *   推广计划 2 条：active / paused 各一；
 *   统一内容 2 条：published / hidden 各一。
 * 覆盖：列表只含公开态、详情字段形状、404 分支、过滤参数与分页参数生效、字段级断言。
 */

import { describe, expect, it } from 'vitest'; // 测试框架
import type Database from 'better-sqlite3'; // 同步 SQLite 类型（夹具写库用）
import { call, createSqlite } from './support.js'; // 测试支撑：内存库 + 请求简写

/** 统一插入公告 */
function insertAnnouncement(db: Database.Database, row: {
  id: string; title: string; body: string; level: 'info' | 'warning' | 'success' | 'danger';
  status: 'draft' | 'published' | 'archived'; published_at: string | null;
  starts_at: string | null; ends_at: string | null; pinned: number;
}): void {
  // 预编译公告插入语句，列顺序与下面的 run 参数一一对应。
  db.prepare(
    // 公告表写入：作者固定 system，时间戳统一取夹具基准时刻。
    `INSERT INTO announcements (id, title, body, level, status, published_at, starts_at, ends_at, pinned, author_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.title, row.body, row.level, row.status, row.published_at, row.starts_at, row.ends_at, row.pinned, 'system', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'); // 按列顺序绑定夹具值
}

/** 统一插入更新日志 */
function insertChangelog(db: Database.Database, row: {
  id: string; version: string; title: string; body: string; changes: string;
  published_at: string | null; status: 'draft' | 'published' | 'archived';
}): void {
  // 预编译更新日志插入语句。
  db.prepare(
    // changelog 表写入：changes 以 JSON 字符串原样落库，详情接口再解析。
    `INSERT INTO changelog_entries (id, version, title, body, changes, published_at, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.version, row.title, row.body, row.changes, row.published_at, row.status, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'); // 绑定日志字段与基准时间
}

/** 统一插入推广计划 */
function insertPromotion(db: Database.Database, row: {
  id: string; name: string; summary: string; target_url: string; status: 'draft' | 'active' | 'paused' | 'archived';
}): void {
  // 预编译推广计划插入语句。
  db.prepare(
    // promotions 表写入：推广码、起止时间留空，预算与点击/转化计数先置 0。
    `INSERT INTO promotions (id, name, summary, target_url, code, starts_at, ends_at, status, budget_cents, click_count, conversion_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
  ).run(row.id, row.name, row.summary, row.target_url, null, null, null, row.status, 0, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'); // 绑定推广字段与基准时间
}

/** 统一插入内容流条目 */
function insertContentItem(db: Database.Database, row: {
  id: string; source: 'community_thread' | 'circle_post' | 'circle_notice'; sourceId: string;
  containerKind: 'board' | 'circle'; containerId: string; kind: string; title: string;
  body: string; status: 'published' | 'hidden' | 'archived'; metricsJson: string;
}): void {
  // 预编译内容条目插入语句。
  db.prepare(
    // content_items 表写入：摘要留空，指标以 metrics_json 文本落库，详情接口再解析。
    `INSERT INTO content_items (id, source, source_id, container_kind, container_id, author_id, kind, title, summary, body, status, metrics_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.source, row.sourceId, row.containerKind, row.containerId, null, row.kind, row.title, '', row.body, row.status, row.metricsJson, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'); // 绑定内容字段与基准时间
}

/** 造最小夹具：公告 / 日志 / 推广 / 内容各含一条公开态与一条非公开态 */
function seedMinimal(db: Database.Database): void {
  // 清掉 schema 自带的种子行，避免种子 published 数据干扰列表长度 / 总数断言
  db.prepare('DELETE FROM announcements').run(); // 清空公告表
  db.prepare('DELETE FROM changelog_entries').run(); // 清空更新日志表
  db.prepare('DELETE FROM promotions').run(); // 清空推广计划表
  db.prepare('DELETE FROM content_items').run(); // 清空内容流表

  // 已发布公告：置顶位 1，应出现在公开列表。
  insertAnnouncement(db, { id: 'ann-pub', title: '公开公告', body: '已发布公告正文', level: 'info', status: 'published', published_at: '2026-11-01T00:00:00.000Z', starts_at: null, ends_at: null, pinned: 1 });
  // 草稿公告：未发布，公开列表与详情都不可见。
  insertAnnouncement(db, { id: 'ann-draft', title: '草稿公告', body: '草稿正文', level: 'warning', status: 'draft', published_at: null, starts_at: null, ends_at: null, pinned: 0 });
  // 归档公告：历史状态，公开接口同样不可见。
  insertAnnouncement(db, { id: 'ann-archived', title: '归档公告', body: '归档正文', level: 'info', status: 'archived', published_at: '2026-10-01T00:00:00.000Z', starts_at: null, ends_at: null, pinned: 0 });

  // 已发布日志：changes 为 JSON 数组字符串，详情需还原成数组。
  insertChangelog(db, { id: 'cl-pub', version: '0.0.2', title: '本次发布', body: '更新日志正文', changes: '["修复已知问题", "优化加载速度"]', published_at: '2026-11-01T00:00:00.000Z', status: 'published' });
  // 草稿日志：未发布，公开接口不可见。
  insertChangelog(db, { id: 'cl-draft', version: '0.0.1', title: '草稿日志', body: '草稿正文', changes: '[]', published_at: null, status: 'draft' });

  // 进行中推广：active 且无有效期限制，应出现在公开推广列表。
  insertPromotion(db, { id: 'promo-active', name: '进行中推广', summary: '推广摘要', target_url: '/community', status: 'active' });
  // 已暂停推广：paused，公开列表不可见。
  insertPromotion(db, { id: 'promo-paused', name: '已暂停推广', summary: '暂停摘要', target_url: '/chat', status: 'paused' });

  // 公开内容：带浏览/点赞指标，详情需解析成 metrics 对象。
  insertContentItem(db, { id: 'ci-pub', source: 'community_thread', sourceId: 'thread-1', containerKind: 'board', containerId: 'board-1', kind: 'video', title: '公开内容', body: '内容正文', status: 'published', metricsJson: '{"views": 12, "likes": 3}' });
  // 隐藏内容：hidden 状态，公开列表与详情都不可见。
  insertContentItem(db, { id: 'ci-hidden', source: 'circle_post', sourceId: 'post-1', containerKind: 'circle', containerId: 'circle-1', kind: 'post', title: '隐藏内容', body: '隐藏正文', status: 'hidden', metricsJson: '{}' });
}

describe('公告公开读', () => {
  // 公告列表只回 published 态，且投影字段不含 level、author_id 等内部列。
  it('列表只回 published，字段投影不含内部列', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入最小公开/非公开夹具
    const res = await call(db, '/api/v1/announcements'); // 匿名拉取公告列表
    expect(res.status).toBe(200); // 公开列表返回 200。
    expect(res.body.total).toBe(1); // 仅 1 条公开公告计入总数。
    expect(res.body.offset).toBe(0); // 缺省偏移为 0。
    expect(res.body.limit).toBe(20); // 缺省分页大小为 20。
    expect(res.body.items).toHaveLength(1); // 列表只返回 1 条公开项。
    const item = res.body.items[0]; // 取出唯一公开公告做字段断言
    expect(item.id).toBe('ann-pub'); // 主键与夹具一致。
    expect(item.title).toBe('公开公告'); // 标题字段正确。
    expect(item.body).toBe('已发布公告正文'); // 正文字段正确。
    expect(item.pinned).toBe(true); // 库内 1 归一为布尔
    expect(typeof item.published_at).toBe('string'); // 发布时间为 ISO 字符串。
    expect(item.level).toBeUndefined(); // 列表不下发级别
    expect(item.author_id).toBeUndefined(); // 内部字段不下发
  });

  // 详情回传 level；草稿、归档、不存在三类均按 404 NOT_FOUND 处理。
  it('详情回传 level；草稿 / 归档 / 不存在均 404 NOT_FOUND', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具

    // 已发布公告详情应返回完整字段，含 level 与 pinned。
    const ok = await call(db, '/api/v1/announcements/ann-pub');
    expect(ok.status).toBe(200); // 详情成功返回 200。
    expect(ok.body.announcement.id).toBe('ann-pub'); // 主键一致。
    expect(ok.body.announcement.level).toBe('info'); // 详情下发级别字段。
    expect(ok.body.announcement.pinned).toBe(true); // 置顶布尔归一正确。
    expect(typeof ok.body.announcement.published_at).toBe('string'); // 发布时间为字符串。
    // 详情字段集合与白名单一致，不多带内部列。
    expect(Object.keys(ok.body.announcement).sort()).toEqual(['body', 'id', 'level', 'pinned', 'published_at', 'title'].sort());

    // 逐个核对草稿、归档、不存在三类不可见标识都返回 404。
    for (const id of ['ann-draft', 'ann-archived', 'ann-nonexistent']) {
      const res = await call(db, `/api/v1/announcements/${id}`); // 请求不可见公告详情
      expect(res.status).toBe(404); // 不可见一律 404。
      expect(res.body.code).toBe('NOT_FOUND'); // 错误码为 NOT_FOUND。
    }
  });
});

describe('更新日志公开读', () => {
  // 日志列表只回 published 态，列表条目不下发 changes 变更清单。
  it('列表只回 published，条目不含 changes 字段', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/changelog'); // 匿名拉取日志列表
    expect(res.status).toBe(200); // 公开列表返回 200。
    expect(res.body.total).toBe(1); // 仅 1 条已发布日志。
    expect(res.body.items).toHaveLength(1); // 列表长度为 1。
    const item = res.body.items[0]; // 取唯一日志条目断言
    expect(item.id).toBe('cl-pub'); // 主键一致。
    expect(item.version).toBe('0.0.2'); // 版本号正确。
    expect(item.title).toBe('本次发布'); // 标题正确。
    expect(item.body).toBe('更新日志正文'); // 正文正确。
    expect(item.published_at).toBe('2026-11-01T00:00:00.000Z'); // 发布时间正确。
    expect(item.changes).toBeUndefined(); // 列表不下发变更清单
  });

  // 版本聚合视图按版本分组，每版本一条，附 latest_id 与 entry_count。
  it('版本聚合视图每版本一条，附 latest_id 与 entry_count', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/changelog/versions'); // 拉取版本聚合视图
    expect(res.status).toBe(200); // 聚合视图返回 200。
    expect(res.body.items).toHaveLength(1); // 仅 0.0.2 一个可见版本。
    const group = res.body.items[0]; // 取唯一版本组断言
    expect(group.version).toBe('0.0.2'); // 版本号正确。
    expect(group.title).toBe('本次发布'); // 组内标题取最新一条。
    expect(group.published_at).toBe('2026-11-01T00:00:00.000Z'); // 组内最新发布时间。
    expect(group.latest_id).toBe('cl-pub'); // 最新条目主键正确。
    expect(group.entry_count).toBe(1); // 该版本下条目数为 1。
  });

  // 详情把 changes 字符串还原成数组；草稿与不存在均 404。
  it('详情还原 changes 字符串数组；草稿 / 不存在均 404', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具

    // 已发布日志详情应把 changes JSON 解析为字符串数组。
    const ok = await call(db, '/api/v1/changelog/cl-pub');
    expect(ok.status).toBe(200); // 详情返回 200。
    expect(ok.body.entry.id).toBe('cl-pub'); // 主键一致。
    expect(ok.body.entry.version).toBe('0.0.2'); // 版本号正确。
    expect(ok.body.entry.changes).toEqual(['修复已知问题', '优化加载速度']); // changes 已还原为数组。

    // 草稿日志不可见，返回 404。
    const draft = await call(db, '/api/v1/changelog/cl-draft');
    expect(draft.status).toBe(404); // 草稿 404。
    expect(draft.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。

    // 不存在的日志同样 404。
    const missing = await call(db, '/api/v1/changelog/cl-nonexistent');
    expect(missing.status).toBe(404); // 不存在 404。
    expect(missing.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });
});

describe('推广计划公开读', () => {
  // 推广列表只回 active 且在有效期内的计划，统计列与推广码不下发。
  it('只回 active 且在有效期内，统计列与推广码不下发', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/promotions'); // 匿名拉取推广列表
    expect(res.status).toBe(200); // 公开列表返回 200。
    expect(res.body.items).toHaveLength(1); // 仅 1 条进行中推广。
    const item = res.body.items[0]; // 取唯一推广断言
    expect(item.id).toBe('promo-active'); // 主键一致。
    expect(item.name).toBe('进行中推广'); // 名称正确。
    expect(item.summary).toBe('推广摘要'); // 摘要正确。
    expect(item.target_url).toBe('/community'); // 跳转地址正确。
    expect(item.starts_at).toBeNull(); // 无起始时间。
    expect(item.ends_at).toBeNull(); // 无截止时间。
    expect(item.status).toBe('active'); // 状态为 active。
    expect(item.code).toBeUndefined(); // 推广码属内部字段不下发。
    expect(item.budget_cents).toBeUndefined(); // 预算字段不下发。
    expect(item.click_count).toBeUndefined(); // 点击计数不下发。
  });
});

describe('统一内容流公开读', () => {
  // 内容流列表只回 published 态，条目不含 metrics_json 与解析后的 metrics。
  it('列表只回 published，条目不含 metrics_json / metrics', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具
    const res = await call(db, '/api/v1/content/items'); // 匿名拉取内容流
    expect(res.status).toBe(200); // 公开流返回 200。
    expect(res.body.total).toBe(1); // 仅 1 条公开内容。
    expect(res.body.items).toHaveLength(1); // 列表长度为 1。
    const item = res.body.items[0]; // 取唯一内容断言
    expect(item.id).toBe('ci-pub'); // 主键一致。
    expect(item.source).toBe('community_thread'); // 来源类型正确。
    expect(item.source_id).toBe('thread-1'); // 来源条目主键正确。
    expect(item.container_kind).toBe('board'); // 容器类型为板块。
    expect(item.container_id).toBe('board-1'); // 容器主键正确。
    expect(item.author_id).toBeNull(); // 无作者时为空。
    expect(item.kind).toBe('video'); // 内容类型为视频。
    expect(item.title).toBe('公开内容'); // 标题正确。
    expect(item.body).toBe('内容正文'); // 正文正确。
    expect(item.status).toBe('published'); // 状态为已发布。
    expect(item.metrics_json).toBeUndefined(); // 原始指标文本不下发。
    expect(item.metrics).toBeUndefined(); // 列表也不下发解析后指标。
  });

  // kind 与 container_id 过滤条件生效；非法 kind 按 400 校验失败拒绝。
  it('kind 与 container_id 过滤生效；非法 kind 返回 400', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具

    // 按 video 类型过滤应命中公开视频项。
    const byKind = await call(db, '/api/v1/content/items?kind=video');
    expect(byKind.body.items).toHaveLength(1); // video 命中 1 条。
    // 按 post 类型过滤，公开夹具中无 post 项。
    const byKindEmpty = await call(db, '/api/v1/content/items?kind=post');
    expect(byKindEmpty.body.items).toHaveLength(0); // post 结果为空。

    // 按板块容器过滤应命中 board-1 下内容。
    const byContainer = await call(db, '/api/v1/content/items?container_id=board-1');
    expect(byContainer.body.items).toHaveLength(1); // 命中 1 条。
    // 换圈子容器过滤，公开夹具中无 circle-1 可见项。
    const byContainerOther = await call(db, '/api/v1/content/items?container_id=circle-1');
    expect(byContainerOther.body.items).toHaveLength(0); // 结果为空。

    // 传入不在枚举内的 kind，应在参数校验阶段 400 拒绝。
    const bad = await call(db, '/api/v1/content/items?kind=hack');
    expect(bad.status).toBe(400); // 非法参数返回 400。
    expect(bad.body.code).toBe('VALIDATION_FAILED'); // 错误码为校验失败。
    expect(bad.body.details.param).toBe('kind'); // 定位到 kind 参数。
  });

  // 详情解析 metrics 对象；隐藏项与不存在项均 404。
  it('详情解析 metrics 对象；隐藏项 / 不存在均 404', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入夹具

    // 公开内容详情应把 metrics_json 解析成 metrics 对象，且不下发原始文本。
    const ok = await call(db, '/api/v1/content/items/ci-pub');
    expect(ok.status).toBe(200); // 详情返回 200。
    expect(ok.body.item.id).toBe('ci-pub'); // 主键一致。
    expect(ok.body.item.metrics).toEqual({ views: 12, likes: 3 }); // 指标解析正确。
    expect(ok.body.item.metrics_json).toBeUndefined(); // 原始 JSON 文本不下发。

    // 隐藏内容不可见，返回 404。
    const hidden = await call(db, '/api/v1/content/items/ci-hidden');
    expect(hidden.status).toBe(404); // 隐藏项 404。
    expect(hidden.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。

    // 不存在内容同样 404。
    const missing = await call(db, '/api/v1/content/items/ci-nonexistent');
    expect(missing.status).toBe(404); // 不存在 404。
    expect(missing.body.code).toBe('NOT_FOUND'); // 错误码 NOT_FOUND。
  });
});

describe('分页参数生效', () => {
  // 公告列表 limit/offset 切片与 total 同口径，跨页条目不重复。
  it('公告列表 limit / offset 切片与 total 同口径', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入基础夹具
    // 追加两条已发布公告，凑够三页可切的数据
    insertAnnouncement(db, { id: 'ann-pub-2', title: '公开公告二', body: '正文二', level: 'info', status: 'published', published_at: '2026-11-02T00:00:00.000Z', starts_at: null, ends_at: null, pinned: 0 });
    insertAnnouncement(db, { id: 'ann-pub-3', title: '公开公告三', body: '正文三', level: 'success', status: 'published', published_at: '2026-11-03T00:00:00.000Z', starts_at: null, ends_at: null, pinned: 0 });

    // 第一页：limit=2、offset=0，应返回前两条。
    const first = await call(db, '/api/v1/announcements?limit=2&offset=0');
    expect(first.status).toBe(200); // 分页请求返回 200。
    expect(first.body.total).toBe(3); // 公开公告总数为 3。
    expect(first.body.limit).toBe(2); // 回显分页大小 2。
    expect(first.body.offset).toBe(0); // 回显偏移 0。
    expect(first.body.items).toHaveLength(2); // 第一页两条。

    // 第二页：offset=2，只剩末页一条。
    const second = await call(db, '/api/v1/announcements?limit=2&offset=2');
    expect(second.body.items).toHaveLength(1); // 末页一条。
    expect(second.body.items[0].id).toBe('ann-pub-2'); // 置顶公告与 11-03 公告已在前两页，末页剩 11-02 公告

    // 用 limit=1 连续取前两页，核对相邻页条目不重复。
    const pageOne = await call(db, '/api/v1/announcements?limit=1&offset=0');
    const pageTwo = await call(db, '/api/v1/announcements?limit=1&offset=1');
    expect(pageOne.body.items[0].id).not.toBe(pageTwo.body.items[0].id); // 跨页主键不同。
  });

  // 内容流 limit/offset 切片生效，跨页条目不重复。
  it('内容流 limit / offset 切片生效', async () => {
    const db = createSqlite(); // 独立内存库
    seedMinimal(db); // 灌入基础夹具
    // 追加第二条公开内容，凑够两页可切的数据。
    insertContentItem(db, { id: 'ci-pub-2', source: 'circle_post', sourceId: 'post-2', containerKind: 'circle', containerId: 'circle-2', kind: 'post', title: '公开内容二', body: '正文二', status: 'published', metricsJson: '{}' });

    // 第一页：limit=1、offset=0。
    const all = await call(db, '/api/v1/content/items?limit=1&offset=0');
    expect(all.body.total).toBe(2); // 公开内容总数为 2。
    expect(all.body.items).toHaveLength(1); // 第一页一条。
    // 第二页：offset=1，应返回另一条。
    const next = await call(db, '/api/v1/content/items?limit=1&offset=1');
    expect(next.body.items).toHaveLength(1); // 第二页一条。
    expect(next.body.items[0].id).not.toBe(all.body.items[0].id); // 跨页主键不同。
  });
});
