/**
 * 公告业务函数：公开列表过滤 / 排序，管理端 CRUD。
 * 公开口径：只回 status='published' 且在有效期内；置顶优先，发布时间倒序。
 */

import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常 + 时间有序主键
import type { Db } from '../types.js'; // 数据库连接类型
import { isWithinWindow } from './shared.js'; // 有效期判定：公开详情与列表同一口径

/** 公告行（库内完整字段子集） */
export interface AnnouncementRow {
  id: string; // 对象字段 id：记录一项配置或数据
  title: string; // 对象字段 title：记录一项配置或数据
  body: string; // 对象字段 body：记录一项配置或数据
  level: 'info' | 'warning' | 'success' | 'danger'; // 对象字段 level：记录一项配置或数据
  status: 'draft' | 'published' | 'archived'; // 对象字段 status：记录一项配置或数据
  published_at: string | null; // 对象字段 published_at：记录一项配置或数据
  starts_at: string | null; // 对象字段 starts_at：记录一项配置或数据
  ends_at: string | null; // 对象字段 ends_at：记录一项配置或数据
  pinned: number; // 对象字段 pinned：记录一项配置或数据
  author_id: string | null; // 对象字段 author_id：记录一项配置或数据
  created_at: string; // 对象字段 created_at：记录一项配置或数据
  updated_at: string; // 对象字段 updated_at：记录一项配置或数据
} // 代码块结束

/** 公开列表条目（冻结契约：id / title / body / pinned / published_at） */
export interface PublicAnnouncement {
  id: string; // 对象字段 id：记录一项配置或数据
  title: string; // 对象字段 title：记录一项配置或数据
  body: string; // 对象字段 body：记录一项配置或数据
  pinned: boolean; // 对象字段 pinned：记录一项配置或数据
  published_at: string; // 对象字段 published_at：记录一项配置或数据
} // 代码块结束

/** 公开详情条目：在列表字段之上补级别；author_id 等内部字段不下发。 */
export interface PublicAnnouncementDetail extends PublicAnnouncement {
  level: AnnouncementRow['level']; // 对象字段 level：记录一项配置或数据
} // 代码块结束

/** 新建 / 更新入参（zod 在路由层收口，业务层只认归一后的字段） */
export interface AnnouncementInput {
  title: string; // 对象字段 title：记录一项配置或数据
  body: string; // 对象字段 body：记录一项配置或数据
  level: 'info' | 'warning' | 'success' | 'danger'; // 对象字段 level：记录一项配置或数据
  status: 'draft' | 'published' | 'archived'; // 对象字段 status：记录一项配置或数据
  starts_at: string | null; // 对象字段 starts_at：记录一项配置或数据
  ends_at: string | null; // 对象字段 ends_at：记录一项配置或数据
  pinned: boolean; // 对象字段 pinned：记录一项配置或数据
} // 代码块结束

export type AnnouncementPatch = Partial<AnnouncementInput>; // 导出类型 AnnouncementPatch：跨模块共享的类型定义

/** 校验时间区间：两端都给时截止必须晚于起始。 */
function validateWindow(startsAt: string | null, endsAt: string | null): void {
  if (startsAt && endsAt && endsAt <= startsAt) { // 条件分支：按判断结果选择后续处理路径
    throw new AppError('VALIDATION_FAILED', 'ends_at 必须晚于 starts_at', { field: 'ends_at' }); // 抛出错误：中断当前流程并向上层传递
  } // 代码块结束
} // 代码块结束

/** 公开视图映射：pinned 归一为布尔；published_at 优先取发布时间，回落生效起始，再回落创建时间。 */
function toPublic(row: AnnouncementRow): PublicAnnouncement {
  return { // 返回当前函数的处理结果
    id: row.id, // 对象字段 id：记录一项配置或数据
    title: row.title, // 对象字段 title：记录一项配置或数据
    body: row.body, // 对象字段 body：记录一项配置或数据
    pinned: row.pinned === 1, // 对象字段 pinned：记录一项配置或数据
    published_at: row.published_at ?? row.starts_at ?? row.created_at, // 对象字段 published_at：记录一项配置或数据
  }; // 代码块结束
} // 代码块结束

/** 公开公告列表：草稿 / 归档 / 未生效 / 已过期一律不出现；offset 用于翻页，缺省从第 0 条起。 */
export function listPublicAnnouncements(db: Db, now: string, limit: number, offset = 0): PublicAnnouncement[] {
  const rows = db // 常量 rows：保存固定配置或一次性派生值
    .prepare( // 执行当前业务步骤
      `SELECT id, title, body, level, status, published_at, starts_at, ends_at, pinned, author_id, created_at, updated_at
         FROM announcements
        WHERE status = 'published'
          AND (starts_at IS NULL OR starts_at <= ?)
          AND (ends_at IS NULL OR ends_at > ?)
        ORDER BY pinned DESC, COALESCE(published_at, starts_at, created_at) DESC
        LIMIT ? OFFSET ?`,
    ) // 执行当前业务步骤
    .all(now, now, limit, Math.max(offset, 0)) as AnnouncementRow[]; // 注册 ALL 路由 / 中间件处理器
  return rows.map(toPublic); // 返回当前函数的处理结果
} // 代码块结束

/** 公开公告总数：与列表同一可见性口径（published + 有效期内），不数草稿 / 归档 / 过期行。 */
export function countPublicAnnouncements(db: Db, now: string): number {
  const row = db // 常量 row：保存固定配置或一次性派生值
    .prepare( // 执行当前业务步骤
      `SELECT COUNT(*) AS total FROM announcements
        WHERE status = 'published'
          AND (starts_at IS NULL OR starts_at <= ?)
          AND (ends_at IS NULL OR ends_at > ?)`,
    ) // 执行当前业务步骤
    .get(now, now) as { total: number }; // 注册 GET 路由 / 中间件处理器
  return row.total; // 返回当前函数的处理结果
} // 代码块结束

/**
 * 公开公告详情：不存在 / 非 published / 未生效 / 已过期一律回 404，不区分原因避免泄露内部草稿。
 * 投影只回公开字段，author_id、时间区间等内部字段不下发。
 */
export function getPublicAnnouncement(db: Db, id: string, now: string): PublicAnnouncementDetail {
  const row = getAnnouncement(db, id); // 复用内部 getter：主键缺失已抛 NOT_FOUND
  if (row.status !== 'published' || !isWithinWindow(row.starts_at, row.ends_at, now)) { // 条件判断：成立时进入该分支
    throw new AppError('NOT_FOUND', '公告不存在'); // 条件分支：非公开可见与不存在同响应
  } // 代码块结束
  return { // 返回当前函数的处理结果
    id: row.id, // 对象字段 id：记录一项配置或数据
    title: row.title, // 对象字段 title：记录一项配置或数据
    body: row.body, // 对象字段 body：记录一项配置或数据
    level: row.level, // 对象字段 level：记录一项配置或数据
    pinned: row.pinned === 1, // 对象字段 pinned：记录一项配置或数据
    published_at: row.published_at ?? row.starts_at ?? row.created_at, // 对象字段 published_at：记录一项配置或数据
  }; // 代码块结束
} // 代码块结束

/** 管理端列表：全量状态，按置顶与创建时间倒序；limit 缺省时返回全量以保持旧契约。 */
export function listAdminAnnouncements(db: Db, limit?: number, offset = 0): AnnouncementRow[] {
  if (limit === undefined) { // 未传分页参数：沿用旧行为返回全量
    return db.prepare('SELECT * FROM announcements ORDER BY pinned DESC, created_at DESC, id DESC').all() as AnnouncementRow[];
  }
  return db
    .prepare('SELECT * FROM announcements ORDER BY pinned DESC, created_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(limit, Math.max(offset, 0)) as AnnouncementRow[];
} // 代码块结束

/** 管理端列表总数：供前端按页数拆分。 */
export function countAdminAnnouncements(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS total FROM announcements').get() as { total: number }).total;
} // 代码块结束

/** 按主键取单行；不存在抛 NOT_FOUND。 */
export function getAnnouncement(db: Db, id: string): AnnouncementRow {
  const row = db.prepare('SELECT * FROM announcements WHERE id = ?').get(id) as AnnouncementRow | undefined; // 常量 row：保存固定配置或一次性派生值
  if (!row) throw new AppError('NOT_FOUND', '公告不存在'); // 条件分支：按判断结果选择后续处理路径
  return row; // 返回当前函数的处理结果
} // 代码块结束

/** 新建公告；authorId 由路由层注入（登录用户 ID，引导通道记 system）。 */
export function createAnnouncement(db: Db, input: AnnouncementInput, now: string, authorId: string | null): AnnouncementRow {
  validateWindow(input.starts_at, input.ends_at); // 调用 validateWindow 并处理其返回结果
  const id = `ann-${uuidv7()}`; // 常量 id：保存固定配置或一次性派生值
  const publishedAt = input.status === 'published' ? now : null; // 直接建为已发布时落首次发布时间
  db.prepare( // 执行当前业务步骤
    `INSERT INTO announcements (id, title, body, level, status, published_at, starts_at, ends_at, pinned, author_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run( // 执行当前业务步骤
    id, // 执行当前业务步骤
    input.title, // 执行当前业务步骤
    input.body, // 执行当前业务步骤
    input.level, // 执行当前业务步骤
    input.status, // 执行当前业务步骤
    publishedAt, // 执行当前业务步骤
    input.starts_at, // 执行当前业务步骤
    input.ends_at, // 执行当前业务步骤
    input.pinned ? 1 : 0, // 执行当前业务步骤
    authorId, // 执行当前业务步骤
    now, // 执行当前业务步骤
    now, // 执行当前业务步骤
  ); // 执行当前业务步骤
  return getAnnouncement(db, id); // 返回当前函数的处理结果
} // 代码块结束

/** 局部更新公告；只更新入参出现的字段，updated_at 统一刷新。 */
export function updateAnnouncement(db: Db, id: string, patch: AnnouncementPatch, now: string): AnnouncementRow {
  const existing = getAnnouncement(db, id); // 不存在先抛 404
  const merged: AnnouncementRow = { // 与存量行合并后做区间校验
    ...existing, // 执行当前业务步骤
    ...patch, // 执行当前业务步骤
    pinned: patch.pinned === undefined ? existing.pinned : patch.pinned ? 1 : 0, // 入参布尔归一为库内 0/1
  }; // 代码块结束
  validateWindow(merged.starts_at, merged.ends_at); // 调用 validateWindow 并处理其返回结果

  const fields: Array<keyof AnnouncementPatch> = [ // 常量 fields：保存固定配置或一次性派生值
    'title', // 执行当前业务步骤
    'body', // 执行当前业务步骤
    'level', // 执行当前业务步骤
    'status', // 执行当前业务步骤
    'starts_at', // 执行当前业务步骤
    'ends_at', // 执行当前业务步骤
    'pinned', // 执行当前业务步骤
  ]; // 执行当前业务步骤
  const assignments: string[] = []; // 常量 assignments：保存固定配置或一次性派生值
  const params: Array<string | number | null> = []; // 常量 params：保存固定配置或一次性派生值
  for (const field of fields) { // 循环：逐项遍历集合并执行相同处理
    if (!(field in patch)) continue; // 未传入的字段保持原样
    assignments.push(`${field} = ?`); // 执行当前业务步骤
    params.push(field === 'pinned' ? (patch.pinned ? 1 : 0) : (patch[field] as string | null)); // 执行当前业务步骤
  } // 代码块结束
  if (assignments.length === 0) return existing; // 空补丁直接回读，不刷时间戳
  assignments.push('updated_at = ?'); // 执行当前业务步骤
  params.push(now, id); // 执行当前业务步骤
  db.prepare(`UPDATE announcements SET ${assignments.join(', ')} WHERE id = ?`).run(...params); // 执行当前业务步骤
  return getAnnouncement(db, id); // 返回当前函数的处理结果
} // 代码块结束

/** 删除公告；不存在抛 NOT_FOUND。 */
export function deleteAnnouncement(db: Db, id: string): void {
  const changed = db.prepare('DELETE FROM announcements WHERE id = ?').run(id); // 常量 changed：保存固定配置或一次性派生值
  if (changed.changes === 0) throw new AppError('NOT_FOUND', '公告不存在'); // 条件分支：按判断结果选择后续处理路径
} // 代码块结束

/**
 * 发布公告：draft / archived → published；已是 published 抛 409。
 * published_at 仅首次发布写入（COALESCE 保留历史发布时间，重发不覆盖）。
 */
export function publishAnnouncement(db: Db, id: string, now: string): AnnouncementRow {
  const row = getAnnouncement(db, id); // 常量 row：保存固定配置或一次性派生值
  if (row.status === 'published') { // 条件分支：按判断结果选择后续处理路径
    throw new AppError('CONFLICT', '公告已是发布状态', { from: row.status, to: 'published' }); // 抛出错误：中断当前流程并向上层传递
  } // 代码块结束
  db.prepare( // 执行当前业务步骤
    `UPDATE announcements
        SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ?
      WHERE id = ?`,
  ).run(now, now, id); // 执行当前业务步骤
  return getAnnouncement(db, id); // 返回当前函数的处理结果
} // 代码块结束

/** 归档公告：draft / published → archived；已是 archived 抛 409。 */
export function archiveAnnouncement(db: Db, id: string, now: string): AnnouncementRow {
  const row = getAnnouncement(db, id); // 常量 row：保存固定配置或一次性派生值
  if (row.status === 'archived') { // 条件分支：按判断结果选择后续处理路径
    throw new AppError('CONFLICT', '公告已是归档状态', { from: row.status, to: 'archived' }); // 抛出错误：中断当前流程并向上层传递
  } // 代码块结束
  db.prepare(`UPDATE announcements SET status = 'archived', updated_at = ? WHERE id = ?`).run(now, id); // 执行当前业务步骤
  return getAnnouncement(db, id); // 返回当前函数的处理结果
} // 代码块结束
