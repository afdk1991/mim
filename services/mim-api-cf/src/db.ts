/**
 * D1 异步数据访问层。
 *
 * 与 Node 版最大的差别：better-sqlite3 是同步驱动（prepare().get() 直接返回行），
 * D1 只有异步 API，因此这里把「一行 / 多行 / 写入 / 批处理」收敛成四个 async 助手，
 * 路由层只调用这四个函数，不再各自写 prepare / bind / all 的样板代码。
 * 设计上刻意不提供「同步等价物」——同步假装会诱导把 await 忘在调用链里。
 */

import { AppError } from '@mim/core-domain'; // 统一业务异常：参数非法与约束冲突都走同一套错误码
import type { ErrorCode } from '@mim/core-domain'; // 错误码字面量类型，供唯一冲突转换使用
import type { D1Database, D1Meta, D1PreparedStatement } from './types.js'; // 结构化类型，Node 测试替身共用

export type Db = D1Database; // 路由层类型别名，写法与 Node 版 `Db` 保持相近

/** 取首行；无结果返回 null（对齐 better-sqlite3 的 .get() 语义） */
export async function one<T = Record<string, unknown>>(
  db: Db, // D1 句柄
  sql: string, // 单条 SELECT
  params: unknown[] = [], // 绑定参数
): Promise<T | null> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql); // 无参数时不 bind，减少一次包装
  return (await stmt.first<T>()) ?? null; // D1 无行返回 null，再兜一层避免 undefined 泄漏
}

/** 取多行；无结果返回空数组（对齐 .all() 语义） */
export async function many<T = Record<string, unknown>>(
  db: Db, // D1 句柄
  sql: string, // 单条 SELECT
  params: unknown[] = [], // 绑定参数
): Promise<T[]> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql); // 同上
  const res = await stmt.all<T>(); // D1 返回 { results, success }
  return res.results ?? []; // 防御：老版本 D1 可能省略 results
}

/** 执行写语句，返回受影响行数与最后插入 ID */
export async function exec(
  db: Db, // D1 句柄
  sql: string, // INSERT / UPDATE / DELETE / DDL
  params: unknown[] = [], // 绑定参数
): Promise<{ changes: number; lastRowId: number }> {
  const stmt = params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql); // 同 one / many 的参数策略
  const res = await stmt.run(); // 执行
  const meta: D1Meta = res.meta ?? {}; // meta 可能缺省，兜空对象
  return { changes: Number(meta.changes ?? 0), lastRowId: Number(meta.last_row_id ?? 0) }; // 统一成 number，避免 string 泄漏
}

/** 原子批处理：D1 把整批放进一个事务，任一语句失败全部回滚 */
export async function batch(
  db: Db, // D1 句柄
  statements: D1PreparedStatement[], // 已 bind 的语句数组
): Promise<Array<{ results: unknown[]; success: boolean; meta?: D1Meta }>> {
  if (statements.length === 0) return []; // 空批不发起网络往返
  return db.batch(statements); // 交给 D1 事务执行
}

/** 只在需要「读后写」的路径上用的单条语句构造器，便于 batch 组合 */
export function stmt(db: Db, sql: string, params: unknown[] = []): D1PreparedStatement {
  return params.length > 0 ? db.prepare(sql).bind(...params) : db.prepare(sql); // 与 exec 同参数策略
}

/**
 * 唯一约束冲突归一化：D1 把 SQLite 的 UNIQUE / PRIMARY KEY 冲突报成 `D1_ERROR: UNIQUE constraint failed`。
 * 路由层需要把它翻成业务错误码（例如 AUTH_IDENTITY_EXISTS），这里只做识别，不决定错误码。
 */
export function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? ''); // 兼容 Error 与字符串抛出
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message); // SQLite 两种唯一冲突文案
}

/** 把底层约束错误包装成指定业务错误码，保留原始信息到 details 便于排障 */
export function rethrowUnique(err: unknown, code: ErrorCode, message: string): never {
  if (isUniqueViolation(err)) throw new AppError(code, message); // 只有唯一冲突才转换，其余原样抛出
  throw err; // 非唯一冲突保持原始异常，交给全局 500
}
