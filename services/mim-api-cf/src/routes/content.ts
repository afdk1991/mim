/**
 * 内容域公开只读接口（公告 / 更新日志 / 推广计划 / 统一内容流）。
 *
 * 与 Node 版 `routes/content-ops.ts`、`routes/content-unified.ts` 的公开契约逐字段对齐：
 *   GET /announcements          → { items: [{ id, title, body, pinned, published_at }], total, offset, limit }
 *   GET /announcements/:id      → { announcement: { id, title, body, level, pinned, published_at } }
 *   GET /changelog              → { items: [{ id, version, title, body, published_at }], total, offset, limit }
 *   GET /changelog/versions     → { items: [{ version, title, published_at, latest_id, entry_count }] }
 *   GET /changelog/:id          → { entry: { id, version, title, body, published_at, changes } }
 *   GET /promotions             → { items: [{ id, name, summary, target_url, starts_at, ends_at, status }] }
 *   GET /content/items          → { items: ContentItem[], total, offset, limit }
 *   GET /content/items/:id      → { item: ContentItem & { metrics } }
 *
 * 可见性口径与 Node 版一致：公告 / 更新日志只回 published；推广只回 active 且在有效期内；
 * 统一内容流只回 published。草稿 / 归档 / 未生效 / 过期与不存在一律 404，不区分原因。
 * 本文件只实现匿名只读；写接口与 /admin/content/* 留待后续阶段迁移。
 */

import { Hono } from 'hono'; // 轻量路由
import { AppError } from '@mim/core-domain'; // 统一业务异常：NOT_FOUND / VALIDATION_FAILED
import { many, one } from '../db.js'; // D1 异步查询助手
import type { AppEnv } from '../types.js'; // 上下文类型

export const contentRouter = new Hono<AppEnv>();

// ===== 一、共享类型与小工具（口径照抄 Node 版 content/* 业务函数）=====

/** 公告行（库内完整字段子集，与 Node 版 AnnouncementRow 对齐） */
interface AnnouncementRow {
  id: string; // 公告主键
  title: string; // 标题
  body: string; // 正文
  level: 'info' | 'warning' | 'success' | 'danger'; // 级别
  status: 'draft' | 'published' | 'archived'; // 状态机
  published_at: string | null; // 首次发布时间
  starts_at: string | null; // 生效起始（NULL 表示立即生效）
  ends_at: string | null; // 生效截止（开区间，NULL 表示长期有效）
  pinned: number; // 1 置顶
  author_id: string | null; // 发布人（内部字段，不下发）
  created_at: string; // 创建时间
  updated_at: string; // 更新时间
}

/** 公告公开列表条目（冻结契约：id / title / body / pinned / published_at） */
interface PublicAnnouncement {
  id: string; // 公告主键
  title: string; // 标题
  body: string; // 正文
  pinned: boolean; // 置顶标记（库内 0/1 归一为布尔）
  published_at: string; // 发布时间（优先发布时间，回落生效起始，再回落创建时间）
}

/** 更新日志行（库内完整字段子集） */
interface ChangelogRow {
  id: string; // 日志主键
  version: string; // 语义版本号
  title: string; // 标题
  body: string; // 正文
  changes: string; // 变更清单 JSON 字符串数组
  published_at: string | null; // 发布时间
  status: 'draft' | 'published' | 'archived'; // 状态机
  created_at: string; // 创建时间
  updated_at: string; // 更新时间
}

/** 更新日志公开列表条目（冻结契约：id / version / title / body / published_at） */
interface PublicChangelogEntry {
  id: string; // 日志主键
  version: string; // 语义版本号
  title: string; // 标题
  body: string; // 正文
  published_at: string | null; // 发布时间
}

/** 更新日志按版本聚合视图条目 */
interface ChangelogVersionGroup {
  version: string; // 版本号
  title: string; // 代表条目标题
  published_at: string | null; // 代表条目发布时间
  latest_id: string; // 最新一条主键
  entry_count: number; // 同版本条目数
}

/** 推广计划行（库内完整字段子集） */
interface PromotionRow {
  id: string; // 计划主键
  name: string; // 名称
  summary: string; // 摘要
  target_url: string; // 落地页
  code: string | null; // 推广码（内部字段，不下发）
  starts_at: string | null; // 活动起始
  ends_at: string | null; // 活动截止（开区间）
  status: 'draft' | 'active' | 'paused' | 'archived'; // 状态机
  budget_cents: number; // 预算（仅统计，不下发）
  click_count: number; // 累计点击（内部统计，不下发）
  conversion_count: number; // 累计转化（内部统计，不下发）
  created_at: string; // 创建时间
  updated_at: string; // 更新时间
}

/** 推广计划公开列表条目（冻结契约：id / name / summary / target_url / starts_at / ends_at / status） */
interface PublicPromotion {
  id: string; // 计划主键
  name: string; // 名称
  summary: string; // 摘要
  target_url: string; // 落地页
  starts_at: string | null; // 活动起始
  ends_at: string | null; // 活动截止
  status: string; // 状态
}

/** 统一内容条目（content_items 表公开投影） */
interface ContentItem {
  id: string; // 统一主键
  source: 'community_thread' | 'circle_post' | 'circle_notice'; // 来源
  source_id: string; // 源表主键
  container_kind: 'board' | 'circle'; // 容器类型
  container_id: string; // 容器主键
  author_id: string | null; // 作者
  kind: string; // 内容形态
  title: string; // 标题
  summary: string; // 摘要
  body: string; // 正文
  status: string; // 状态
  created_at: string; // 发布时间
  updated_at: string; // 更新时间
}

/** 统一内容条目详情：在条目字段之上补 metrics 解析后的计数对象 */
type ContentItemDetail = ContentItem & { metrics: Record<string, unknown> };

/** 内容形态合法枚举：与回填可产生的 kind 取值一致；未在枚举内的筛选参数按 400 拒绝 */
const CONTENT_KINDS = ['text', 'video', 'gallery', 'series', 'qa', 'poll', 'notice', 'post'] as const;

/** 公开列表缺省条数（公告 / 更新日志） */
const DEFAULT_LIMIT = 20;
/** 公开列表单页硬上限（公告 / 更新日志） */
const MAX_LIMIT = 50;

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

/**
 * 有效期判定：starts_at 为空表示立即生效，ends_at 为空表示长期有效；
 * 区间为左闭右开 [starts_at, ends_at)，与 Node 版 isWithinWindow 同一口径。
 */
function isWithinWindow(startsAt: string | null | undefined, endsAt: string | null | undefined, now: string): boolean {
  if (startsAt && startsAt > now) return false; // 尚未到生效起始
  if (endsAt && endsAt <= now) return false; // 已过截止时间（开区间）
  return true; // 窗口内或无边界
}

/** 解析 changes JSON 文本：脏数据 / 空串降级为空数组，避免详情 500（对齐 Node 版 parseChanges） */
function parseChanges(raw: string): string[] {
  if (!raw || !raw.trim()) return []; // 空串视为无变更清单
  try {
    const parsed: unknown = JSON.parse(raw); // 日志条目：解析变更清单
    if (!Array.isArray(parsed)) return []; // 非数组降级
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0); // 只保留非空字符串条目
  } catch {
    return []; // 脏数据降级为空数组
  }
}

/** 解析 metrics_json：空值 / 脏 JSON 降级为空对象，避免详情 500（对齐 Node 版 parseMetrics） */
function parseMetrics(raw: string | null): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}; // 空值视为无计数
  try {
    const parsed: unknown = JSON.parse(raw); // 内容服务：解析计数快照
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; // 只接受普通对象
  } catch {
    return {}; // 脏数据降级为空对象
  }
}

/** 语义版本解析结果：无法解析为 x.y.z 数字元组时返回 null（对齐 semver.coerce 的兜底口径） */
interface ParsedVersion {
  major: number; // 主版本
  minor: number; // 次版本
  patch: number; // 修订号
  prerelease: string[] | null; // 预发布段（无则 null）
}

/** 从版本字符串里提取首个 x.y.z 数字元组；取不到返回 null */
function coerceVersion(raw: string): ParsedVersion | null {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw); // 数字元组 + 可选预发布段
  if (!match) return null; // 非法版本号
  const prerelease = match[4] ? match[4].split('.') : null; // 预发布按点分段
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

/** 预发布段比较：正式版高于预发布；段内数字优先按数值比较，其余字典序 */
function comparePrerelease(a: string[] | null, b: string[] | null): number {
  if (a === null && b === null) return 0; // 都是正式版
  if (a === null) return 1; // 正式版高于预发布
  if (b === null) return -1; // a 预发布而 b 正式：b 排前
  const len = Math.max(a.length, b.length); // 逐段比较
  for (let i = 0; i < len; i += 1) {
    const sa = a[i]; // 当前段（可能缺省）
    const sb = b[i];
    if (sa === undefined) return -1; // 短预发布段在前
    if (sb === undefined) return 1; // b 段缺省而 a 有值：a 排前
    const na = Number(sa); // 数字段按数值比较
    const nb = Number(sb);
    const aNum = sa !== '' && Number.isFinite(na);
    const bNum = sb !== '' && Number.isFinite(nb);
    if (aNum && bNum) {
      if (na !== nb) return na - nb;
    } else if (aNum) {
      return -1; // 数字段优先级低于字符串段（semver 口径）
    } else if (bNum) {
      return 1;
    } else {
      const cmp = sa.localeCompare(sb); // 字符串段字典序
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

/**
 * 语义版本比较：返回 -1/0/1；非法版本回落字典序，且排在合法版本之后
 * （对齐 Node 版 compareVersion：semver.compare + coerce 兜底）。
 */
function compareVersion(a: string, b: string): number {
  const pa = coerceVersion(a);
  const pb = coerceVersion(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    return comparePrerelease(pa.prerelease, pb.prerelease);
  }
  if (pa) return 1; // a 合法 b 非法：a 排后（倒序时 b 在前）
  if (pb) return -1;
  return a.localeCompare(b); // 都非法：字典序兜底
}

// ===== 二、公告 =====

/** 公告公开视图映射：pinned 归一为布尔；published_at 优先发布时间，回落生效起始，再回落创建时间 */
function toPublicAnnouncement(row: AnnouncementRow): PublicAnnouncement {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    pinned: row.pinned === 1,
    published_at: row.published_at ?? row.starts_at ?? row.created_at,
  };
}

/** 公开公告列表：置顶优先 + 发布时间倒序，只回已发布且在有效期内；total 为同口径真实 COUNT(*) */
contentRouter.get('/announcements', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const now = new Date().toISOString(); // 当前时间（有效期判定基准）
  const limit = parseLimit(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT); // 分页条数
  const offset = parseOffset(c.req.query('offset')); // 分页偏移：非法 / 负数回落 0
  const rows = await many<AnnouncementRow>(
    db,
    `SELECT id, title, body, level, status, published_at, starts_at, ends_at, pinned, author_id, created_at, updated_at
       FROM announcements
      WHERE status = 'published'
        AND (starts_at IS NULL OR starts_at <= ?)
        AND (ends_at IS NULL OR ends_at > ?)
      ORDER BY pinned DESC, COALESCE(published_at, starts_at, created_at) DESC
      LIMIT ? OFFSET ?`,
    [now, now, limit, Math.max(offset, 0)],
  );
  const totalRow = await one<{ total: number }>(
    db,
    `SELECT COUNT(*) AS total FROM announcements
      WHERE status = 'published'
        AND (starts_at IS NULL OR starts_at <= ?)
        AND (ends_at IS NULL OR ends_at > ?)`,
    [now, now],
  );
  return c.json({ items: rows.map(toPublicAnnouncement), total: totalRow?.total ?? 0, offset, limit }); // 分页结构：items / total / offset / limit
});

/** 公开公告详情：不存在 / 非 published / 未生效 / 过期均回 404，不回传 author_id 等内部字段 */
contentRouter.get('/announcements/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const id = c.req.param('id'); // 路径参数
  const now = new Date().toISOString(); // 当前时间
  const row = await one<AnnouncementRow>(db, 'SELECT * FROM announcements WHERE id = ?', [id]);
  if (!row || row.status !== 'published' || !isWithinWindow(row.starts_at, row.ends_at, now)) {
    throw new AppError('NOT_FOUND', '公告不存在'); // 非公开可见与不存在同响应，避免泄露内部草稿
  }
  return c.json({
    announcement: {
      id: row.id,
      title: row.title,
      body: row.body,
      level: row.level,
      pinned: row.pinned === 1,
      published_at: row.published_at ?? row.starts_at ?? row.created_at,
    },
  });
});

// ===== 三、更新日志 =====

/** 更新日志公开视图映射：与列表冻结契约一致 */
function toPublicChangelog(row: ChangelogRow): PublicChangelogEntry {
  return { id: row.id, version: row.version, title: row.title, body: row.body, published_at: row.published_at };
}

/** 公开更新日志：只回已发布；先按语义版本倒序，同版本内按发布时间倒序；排序后切片保证跨页顺序稳定 */
contentRouter.get('/changelog', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const limit = parseLimit(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT); // 分页条数
  const offset = parseOffset(c.req.query('offset')); // 分页偏移
  const rows = await many<ChangelogRow>(
    db,
    "SELECT * FROM changelog_entries WHERE status = 'published' ORDER BY published_at DESC, id DESC",
  );
  rows.sort((a, b) => {
    const byVersion = compareVersion(b.version, a.version); // 版本倒序
    if (byVersion !== 0) return byVersion;
    return (b.published_at ?? '').localeCompare(a.published_at ?? ''); // 同版本时间倒序
  });
  const totalRow = await one<{ total: number }>(db, "SELECT COUNT(*) AS total FROM changelog_entries WHERE status = 'published'");
  const start = Math.max(offset, 0); // 偏移兜底
  const items = rows.slice(start, start + limit).map(toPublicChangelog); // 排序后切片
  return c.json({ items, total: totalRow?.total ?? 0, offset, limit });
});

/** 更新日志按版本聚合视图：每版本取最新一条 + 条目数，版本倒序。须先于 /changelog/:id 注册避免被通配段吞并 */
contentRouter.get('/changelog/versions', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const rows = await many<ChangelogRow>(
    db,
    "SELECT * FROM changelog_entries WHERE status = 'published' ORDER BY published_at DESC, id DESC",
  );
  const groups = new Map<string, ChangelogVersionGroup>(); // 版本号 → 聚合条目
  for (const row of rows) {
    const existing = groups.get(row.version);
    if (!existing) {
      groups.set(row.version, {
        version: row.version,
        title: row.title,
        published_at: row.published_at,
        latest_id: row.id,
        entry_count: 1,
      });
    } else {
      existing.entry_count += 1; // 列表已按时间倒序，首条即最新，同版本追加计数
    }
  }
  const items = [...groups.values()].sort((a, b) => compareVersion(b.version, a.version)); // 版本倒序
  return c.json({ items });
});

/** 公开更新日志详情：不存在 / 草稿 / 归档均回 404；changes 还原为字符串数组 */
contentRouter.get('/changelog/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const id = c.req.param('id'); // 路径参数
  const row = await one<ChangelogRow>(db, 'SELECT * FROM changelog_entries WHERE id = ?', [id]);
  if (!row || row.status !== 'published') {
    throw new AppError('NOT_FOUND', '更新日志不存在'); // 草稿 / 归档与不存在同响应
  }
  return c.json({
    entry: {
      id: row.id,
      version: row.version,
      title: row.title,
      body: row.body,
      published_at: row.published_at,
      changes: parseChanges(row.changes), // 变更清单数组
    },
  });
});

// ===== 四、推广计划 =====

/** 推广计划公开视图映射：统计列与推广码不下发 */
function toPublicPromotion(row: PromotionRow): PublicPromotion {
  return {
    id: row.id,
    name: row.name,
    summary: row.summary,
    target_url: row.target_url,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    status: row.status,
  };
}

/** 公开推广计划：只回进行中且在有效期内的条目 */
contentRouter.get('/promotions', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const now = new Date().toISOString(); // 当前时间
  const rows = await many<PromotionRow>(
    db,
    `SELECT * FROM promotions
      WHERE status = 'active'
        AND (starts_at IS NULL OR starts_at <= ?)
        AND (ends_at IS NULL OR ends_at > ?)
      ORDER BY created_at DESC, id DESC`,
    [now, now],
  );
  return c.json({ items: rows.map(toPublicPromotion) });
});

// ===== 五、统一内容流 =====

/** 统一内容条目列表投影字段（与 Node 版 ContentItem 一致，不含 metrics_json） */
const CONTENT_ITEM_COLUMNS =
  'id, source, source_id, container_kind, container_id, author_id, kind, title, summary, body, status, created_at, updated_at';

/** 统一内容流：公开只读，按容器 / 形态过滤，按时间倒序；offset 用于翻页 */
contentRouter.get('/content/items', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const rawKind = (c.req.query('kind') ?? '').trim(); // 形态过滤原始值
  if (rawKind && !CONTENT_KINDS.includes(rawKind as (typeof CONTENT_KINDS)[number])) {
    throw new AppError('VALIDATION_FAILED', '内容形态非法', { param: 'kind', allowed: [...CONTENT_KINDS] }); // 非法枚举 400，不落到 SQL 模糊匹配
  }
  const kind = rawKind || undefined; // 空串回落不过滤
  const containerId = c.req.query('container_id') || undefined; // 板块 / 圈子过滤
  const limit = parseLimit(c.req.query('limit'), 50, 200); // 分页条数：默认 50、上限 200
  const offset = parseOffset(c.req.query('offset')); // 分页偏移：0 起算

  const where: string[] = ['status = ?']; // 默认只出已发布内容，隐藏与归档不外泄
  const values: Array<string | number> = ['published'];
  if (kind) {
    where.push('kind = ?');
    values.push(kind);
  }
  if (containerId) {
    where.push('container_id = ?');
    values.push(containerId);
  }

  const whereSql = where.join(' AND '); // list / count 共用同一 WHERE，保证分页条数与总数口径一致
  const rows = await many<ContentItem>(db, `SELECT ${CONTENT_ITEM_COLUMNS} FROM content_items WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [
    ...values,
    limit,
    Math.max(offset, 0),
  ]);
  const totalRow = await one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM content_items WHERE ${whereSql}`, values);
  return c.json({ items: rows, total: totalRow?.total ?? 0, offset, limit });
});

/** 统一内容快照详情：不存在 / 未发布均回 404；metrics_json 解析为计数对象下发 */
contentRouter.get('/content/items/:id', async (c) => {
  const db = c.env.MIM_DB; // D1 句柄
  const id = c.req.param('id'); // 路径参数
  const row = await one<ContentItem & { metrics_json: string | null }>(
    db,
    `SELECT ${CONTENT_ITEM_COLUMNS}, metrics_json FROM content_items WHERE id = ?`,
    [id],
  );
  if (!row || row.status !== 'published') {
    throw new AppError('NOT_FOUND', '内容不存在'); // 非公开可见与不存在同响应
  }
  const { metrics_json, ...rest } = row; // 拆分计数快照文本与条目字段
  const item: ContentItemDetail = { ...rest, metrics: parseMetrics(metrics_json) };
  return c.json({ item });
});
