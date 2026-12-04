/**
 * 测试支撑：用 better-sqlite3 内存库模拟 D1。
 *
 * 为什么这么做：`wrangler d1 execute --local` 在 Windows 上完全不可用（单条 CREATE TABLE 都 internal error），
 * 而生产 D1 又是远程的、不能拿来做单测。better-sqlite3 与 D1 同为 SQLite 方言，
 * 只要把「同步 API」包一层 async 壳，就能在 vitest 里跑真实的 SQL 与真实的路由逻辑。
 */

import Database from 'better-sqlite3'; // 同步 SQLite 驱动（与 D1 同为 SQLite 方言）
import { readFileSync, readdirSync } from 'node:fs'; // 读取 schema 文件
import { dirname, resolve } from 'node:path'; // 路径解析
import { fileURLToPath } from 'node:url'; // ESM 取当前文件目录
import { createApp } from '../src/app.js'; // 被测应用
import type { D1Database, D1PreparedStatement, Bindings } from '../src/types.js'; // 结构化类型

const here = dirname(fileURLToPath(import.meta.url)); // test 目录
const srcDir = resolve(here, '../../mim-api/src'); // 复用 Node 版单一 schema 真源，避免两套表结构漂移

/** 把多语句 SQL 拆成单条：跳过引号内的分号与行注释 */
export function splitStatements(sql: string): string[] {
  const out: string[] = []; // 结果
  let buf = ''; // 当前语句缓冲
  let quote: string | null = null; // 当前处于单/双引号内
  let lineComment = false; // 行注释状态
  // 逐字符扫描：状态机区分引号、行注释与语句分隔符，避免把字符串里的分号误当结束符
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] as string; // 当前字符
    const next = sql[i + 1]; // 下一个字符
    // 已进入行注释：只在换行处退出，其余注释字符原样跳过
    if (lineComment) {
      if (ch === '\n') {
        lineComment = false; // 行注释在换行结束
        buf += ch; // 换行符保留进缓冲，保证后续语句行号不串
      } // 换行分支结束
      continue; // 注释内容丢弃
    } // 行注释状态分支结束
    // 未在引号内且遇到连续两个短横：进入 SQL 行注释
    if (!quote && ch === '-' && next === '-') {
      lineComment = true; // 进入行注释
      i += 1; // 跳过第二个短横，避免下一轮重复识别
      continue;
    } // 行注释起始判定结束
    // 已在引号内：原样累积，遇到配对引号才退出
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null; // 闭合引号
      continue;
    } // 引号内分支结束
    // 未在引号内且命中引号起始：记录当前引号类型
    if (ch === "'" || ch === '"') {
      quote = ch; // 进入引号
      buf += ch;
      continue;
    } // 引号起始分支结束
    // 未在引号内且命中分号：收束当前语句
    if (ch === ';') {
      if (buf.trim()) out.push(buf.trim()); // 收一条语句
      buf = ''; // 清空缓冲准备下一条
      continue;
    } // 分号分支结束
    buf += ch; // 普通字符累积进当前语句
  } // 字符扫描循环结束
  if (buf.trim()) out.push(buf.trim()); // 末尾无分号的语句
  return out;
} // 语句拆分函数结束

/** 把 `ALTER_ADD: 表.列 定义` 指令行翻成真正的 ALTER TABLE 语句 */
function expandAlterDirectives(sql: string): string {
  return sql
    .split(/\r?\n/) // 按行切分，逐行识别指令
    .map((line) => {
      const m = line.match(/^\s*ALTER_ADD:\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s+(.+)$/); // 指令行格式
      return m ? `ALTER TABLE ${m[1]} ADD COLUMN ${m[2]} ${m[3]};` : line; // 命中则转换
    }) // 逐行映射结束
    .join('\n'); // 还原为多行脚本
} // 补列指令展开函数结束

/** 按 schema.sql + schema.d/*.sql 建库；采用与 D1 导入器一致的三阶段：A 建表/索引 → B 补列 → C 兜底 */
export function createSqlite(): Database.Database {
  const db = new Database(':memory:'); // 内存库，测试结束即释放
  db.pragma('foreign_keys = ON'); // 与生产一致的约束强度
  const files = [resolve(srcDir, 'schema.sql'), ...readdirSync(resolve(srcDir, 'schema.d')).sort().map((f) => resolve(srcDir, 'schema.d', f))]; // 主 schema + 20 个分片
  const base: string[] = []; // A 阶段：建表、索引、种子
  const alters: string[] = []; // B 阶段：补列（必须等所有表建完）
  // 遍历全部 schema 文件，按语句类型分流到建表队列与补列队列
  for (const file of files) {
    const sql = expandAlterDirectives(readFileSync(file, 'utf8')); // 展开补列指令
    for (const statement of splitStatements(sql)) {
      if (/^\s*PRAGMA/i.test(statement)) continue; // D1 不支持 PRAGMA，本地也跳过，保持行为一致
      if (/^\s*ALTER\s+TABLE/i.test(statement)) alters.push(statement); // 补列单独排队
      else base.push(statement); // 其余按原顺序
    } // 单文件语句分流结束
  } // schema 文件遍历结束
  // 先执行建表语句，再执行补列语句；重复列 / 已存在对象只告警不中断
  for (const [phase, statements] of [['A', base], ['B', alters]] as const) {
    for (const statement of statements) {
      try {
        db.exec(statement); // 执行单条
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err); // 兼容非 Error 抛出
        console.warn(`[schema ${phase}] 跳过：${message}`); // 幂等：重复列 / 已存在对象只告警不中断
      } // 单条语句容错结束
    } // 阶段内语句遍历结束
  } // 两阶段执行结束
  return db;
} // 内存库构建函数结束

/** 语句原始 SQL 与参数登记表：batch 需要在同一个同步事务里重放，故按对象身份留底 */
const rawStatements = new WeakMap<D1PreparedStatement, { sql: string; params: unknown[] }>();

/** D1 兼容的语句包装：bind 链式，执行方法返回 Promise */
function makeStatement(sqlite: Database.Database, sql: string, params: unknown[] = []): D1PreparedStatement {
  const api: D1PreparedStatement = {
    // 链式绑定参数：返回新包装实例，避免多个调用方共享同一参数数组
    bind(...values: unknown[]) {
      return makeStatement(sqlite, sql, values); // 返回新包装，避免共享状态
    }, // bind 方法结束
    // 取首行：对齐 D1 first() 语义，支持只回单列
    async first<T>(colName?: string): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...params) as Record<string, unknown> | undefined; // 同步取首行
      if (!row) return null;
      return (colName ? (row[colName] as T) : (row as T)) ?? null; // 支持取单列，对齐 D1 语义
    }, // first 方法结束
    // 取全部行：包装成 D1 的 { results, success } 形状
    async all<T>() {
      return { results: sqlite.prepare(sql).all(...params) as T[], success: true }; // 全部行
    }, // all 方法结束
    // 写语句执行：回写 changes 与 last_row_id，字段名对齐 D1 meta
    async run() {
      const info = sqlite.prepare(sql).run(...params); // 写语句
      return { results: [], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } }; // 与 D1 meta 对齐
    }, // run 方法结束
  }; // 语句包装对象结束
  rawStatements.set(api, { sql, params }); // 登记原始语句，供 batch 在同步事务内重放
  return api;
} // 语句包装工厂结束

/** 把 better-sqlite3 包成 D1Database */
export function d1FromSqlite(sqlite: Database.Database): D1Database {
  return {
    prepare: (sql: string) => makeStatement(sqlite, sql), // 预编译
    // 批量执行：在单个同步事务内按顺序重放已登记语句，任一失败整体回滚
    batch: (async (statements: D1PreparedStatement[]) => {
      const results: Array<{ results: unknown[]; success: boolean; meta?: { changes?: number; last_row_id?: number } }> = []; // 逐条结果
      const tx = sqlite.transaction(() => {
        for (const s of statements) {
          const raw = rawStatements.get(s); // 取回原始 SQL
          if (!raw) throw new Error('batch 只接受由 prepare/bind 产生的语句'); // 防止误传
          const info = sqlite.prepare(raw.sql).run(...raw.params); // 同步执行
          results.push({ results: [], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } });
        } // 语句遍历结束
      }); // 事务闭包定义结束
      tx(); // 原子执行：任一失败全部回滚
      return results;
    }) as D1Database['batch'],
    // 多语句脚本执行：better-sqlite3 直接 exec，不回写逐行 meta
    exec: async (query: string) => {
      sqlite.exec(query); // 多语句脚本
      return { count: 0 };
    }, // exec 方法结束
  }; // D1 替身对象结束
} // D1 适配器工厂结束

/** 构造测试用 Bindings；默认门禁开启、注册关闭，与线上一致 */
export function testBindings(sqlite: Database.Database, overrides: Partial<Bindings> = {}): Bindings {
  return {
    MIM_DB: d1FromSqlite(sqlite), // D1 替身
    MIM_JWT_SECRET: 'test-secret-0123456789abcdef0123456789abcdef', // 32 位以上，满足 HS256 要求
    MIM_FORCE_LOGIN: '1', // 默认开启门禁
    MIM_REGISTRATION_ENABLED: '0', // 默认关闭注册
    MIM_APP_ENV: 'test', // 测试环境
    ...overrides, // 允许单测覆盖
  }; // 绑定对象结束
} // 测试绑定工厂结束

/** 一次请求的简写：返回状态码与解析后的 JSON（非 JSON 时返回文本） */
export async function call(
  sqlite: Database.Database, // 内存库句柄
  path: string, // 请求路径
  init: RequestInit = {}, // 请求方法 / 头 / 体
  bindings?: Partial<Bindings>, // 可覆盖的环境绑定
): Promise<{ status: number; body: any; headers: Headers }> {
  const app = createApp(); // 每次新建，避免中间件状态串场
  const env = testBindings(sqlite, bindings); // 绑定
  const res = await app.request(path, init, env); // Hono 支持第三参注入 Bindings
  const text = await res.text(); // 先取文本，再尝试 JSON
  let body: any = text;
  try {
    body = JSON.parse(text); // 正常接口都返回 JSON
  } catch {
    /* 非 JSON 保持文本 */
  } // JSON 解析容错结束
  return { status: res.status, body, headers: res.headers };
} // 请求简写函数结束
