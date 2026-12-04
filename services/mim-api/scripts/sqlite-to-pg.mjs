#!/usr/bin/env node // 执行当前业务步骤
/**
 * SQLite → PostgreSQL 一次性数据迁移脚本。
 *
 * 用法：
 *   DATABASE_URL=postgres://user:pass@127.0.0.1:5432/mim \
 *     node scripts/sqlite-to-pg.mjs [--sqlite <path>] [--fresh] [--dry-run]
 *
 * --sqlite   源 SQLite 文件，默认 ../data/mim.db（相对本脚本）
 * --fresh    迁移前清空目标库中所有同名表（TRUNCATE ... CASCADE）
 * --dry-run  只统计源表行数与目标表匹配情况，不写入
 *
 * 设计口径：
 *   - 用 session_replication_role=replica 关闭外键触发器，避免表间插入顺序问题（需超级用户）
 *   - 整型按 BigInt 读取后转字符串，避免 64 位 ID 精度丢失
 *   - 列名以目标库 information_schema 为准做交集，源库多出的列只告警不中断
 *   - 逐表 ON CONFLICT DO NOTHING，脚本可重复执行
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path'; // 引入依赖、类型或本地模块绑定
import { fileURLToPath } from 'node:url'; // 引入依赖、类型或本地模块绑定
import Database from 'better-sqlite3'; // 引入依赖、类型或本地模块绑定
import pg from 'pg'; // 引入依赖、类型或本地模块绑定

const HERE = dirname(fileURLToPath(import.meta.url)); // 常量 HERE：保存固定配置或一次性派生值
const args = process.argv.slice(2); // 常量 args：保存固定配置或一次性派生值

function argValue(name, fallback) {
  const i = args.indexOf(name); // 常量 i：保存固定配置或一次性派生值
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback; // 返回当前函数的处理结果
} // 代码块结束

const sqlitePath = resolve(HERE, argValue('--sqlite', '../data/mim.db')); // 常量 sqlitePath：保存固定配置或一次性派生值
const databaseUrl = process.env.DATABASE_URL; // 常量 databaseUrl：保存固定配置或一次性派生值
const fresh = args.includes('--fresh'); // 常量 fresh：保存固定配置或一次性派生值
const dryRun = args.includes('--dry-run'); // 常量 dryRun：保存固定配置或一次性派生值

if (!existsSync(sqlitePath)) { // 条件判断：成立时进入该分支
  console.error(`[migrate] 源库不存在：${sqlitePath}`); // 执行当前业务步骤
  process.exit(1); // 执行当前业务步骤
} // 代码块结束
if (!dryRun && !databaseUrl) { // 条件判断：成立时进入该分支
  console.error('[migrate] 缺少 DATABASE_URL'); // 执行当前业务步骤
  process.exit(1); // 执行当前业务步骤
} // 代码块结束

const db = new Database(sqlitePath, { readonly: true, fileMustExist: true }); // 常量 db：保存固定配置或一次性派生值
db.defaultSafeIntegers(true); // 执行当前业务步骤

/** SQLite 值 → PostgreSQL 参数：BigInt 转字符串，其余原样（null / string / number） */
function toParam(value) {
  if (typeof value === 'bigint') return value.toString(); // 执行当前业务步骤
  return value; // 返回当前函数的处理结果
} // 代码块结束

function listSqliteTables() {
  return db // 返回当前函数的处理结果
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name") // 执行当前业务步骤
    .all() // 执行当前业务步骤
    .map((row) => row.name); // 执行当前业务步骤
} // 代码块结束

function listSqliteColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name); // 返回当前函数的处理结果
} // 代码块结束

function countSqlite(table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; // 返回当前函数的处理结果
} // 代码块结束

const SUMMARY = []; // 常量 SUMMARY：保存固定配置或一次性派生值

async function main() {
  const tables = listSqliteTables(); // 常量 tables：保存固定配置或一次性派生值
  console.log(`[migrate] 源库：${sqlitePath}`); // 执行当前业务步骤
  console.log(`[migrate] 源表数量：${tables.length}`); // 执行当前业务步骤

  if (dryRun) { // 条件判断：成立时进入该分支
    // 循环体：逐项处理集合元素
    for (const table of tables) {
      SUMMARY.push({ table, source: countSqlite(table).toString(), inserted: '-', target: '-' }); // 执行当前业务步骤
    } // 代码块结束
    printSummary(); // 执行当前业务步骤
    return; // 返回当前函数的处理结果
  } // 代码块结束

  const client = new pg.Client({ connectionString: databaseUrl }); // 常量 client：保存固定配置或一次性派生值
  await client.connect(); // 执行当前业务步骤
  try { // 进入尝试块，异常在下方统一捕获
    await client.query('SET session_replication_role = replica'); // 执行当前业务步骤

    if (fresh) { // 条件判断：成立时进入该分支
      const existing = await existingTargetTables(client); // 常量 existing：保存固定配置或一次性派生值
      const toTruncate = tables.filter((t) => existing.has(t)); // 常量 toTruncate：保存固定配置或一次性派生值
      if (toTruncate.length > 0) { // 条件判断：成立时进入该分支
        console.log(`[migrate] TRUNCATE ${toTruncate.length} 张目标表`); // 执行当前业务步骤
        await client.query(`TRUNCATE TABLE ${toTruncate.map(quote).join(', ')} CASCADE`); // 执行当前业务步骤
      } // 代码块结束
    } // 代码块结束

    // 循环体：逐项处理集合元素
    for (const table of tables) {
      const columns = await targetColumns(client, table); // 常量 columns：保存固定配置或一次性派生值
      if (!columns) { // 条件判断：成立时进入该分支
        SUMMARY.push({ table, source: countSqlite(table).toString(), inserted: 0, target: '目标库无此表，跳过' }); // 执行当前业务步骤
        continue; // 执行当前业务步骤
      } // 代码块结束

      const sqliteColumns = listSqliteColumns(table); // 常量 sqliteColumns：保存固定配置或一次性派生值
      const usable = sqliteColumns.filter((c) => columns.has(c)); // 常量 usable：保存固定配置或一次性派生值
      const dropped = sqliteColumns.filter((c) => !columns.has(c)); // 常量 dropped：保存固定配置或一次性派生值
      if (dropped.length > 0) { // 条件判断：成立时进入该分支
        console.warn(`[migrate] ${table} 目标库缺少列，已忽略：${dropped.join(', ')}`); // 执行当前业务步骤
      } // 代码块结束
      if (usable.length === 0) { // 条件判断：成立时进入该分支
        SUMMARY.push({ table, source: countSqlite(table).toString(), inserted: 0, target: '无共同列，跳过' }); // 执行当前业务步骤
        continue; // 执行当前业务步骤
      } // 代码块结束

      const rows = db.prepare(`SELECT ${usable.map(quote).join(', ')} FROM ${table}`).all(); // 常量 rows：保存固定配置或一次性派生值
      const inserted = await insertRows(client, table, usable, rows); // 常量 inserted：保存固定配置或一次性派生值
      SUMMARY.push({ table, source: rows.length.toString(), inserted, target: '-' }); // 执行当前业务步骤
      console.log(`[migrate] ${table}: ${rows.length} 行读取，${inserted} 行写入`); // 执行当前业务步骤
    } // 代码块结束

    await client.query('SET session_replication_role = DEFAULT'); // 执行当前业务步骤

    // 循环体：逐项处理集合元素
    for (const item of SUMMARY) {
      item.target = await targetCount(client, item.table); // 执行当前业务步骤
    } // 代码块结束
  } finally { // 无论成败都执行收尾清理
    await client.end(); // 执行当前业务步骤
  } // 代码块结束

  printSummary(); // 执行当前业务步骤
} // 代码块结束

function quote(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`; // 返回当前函数的处理结果
} // 代码块结束

async function existingTargetTables(client) {
  const { rows } = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'", // 执行当前业务步骤
  ); // 执行当前业务步骤
  return new Set(rows.map((r) => r.table_name)); // 返回当前函数的处理结果
} // 代码块结束

async function targetColumns(client, table) {
  const { rows } = await client.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", // 执行当前业务步骤
    [table], // 执行当前业务步骤
  ); // 执行当前业务步骤
  if (rows.length === 0) return null; // 执行当前业务步骤
  return new Set(rows.map((r) => r.column_name)); // 返回当前函数的处理结果
} // 代码块结束

async function targetCount(client, table) {
  const cols = await targetColumns(client, table); // 常量 cols：保存固定配置或一次性派生值
  if (!cols) return '无此表'; // 执行当前业务步骤
  const { rows } = await client.query(`SELECT COUNT(*)::bigint AS n FROM ${quote(table)}`); // 执行当前业务步骤
  return rows[0].n; // 返回当前函数的处理结果
} // 代码块结束

async function insertRows(client, table, columns, rows) {
  if (rows.length === 0) return 0; // 执行当前业务步骤

  const width = columns.length; // 常量 width：保存固定配置或一次性派生值
  const batchSize = Math.max(1, Math.min(500, Math.floor(60000 / width))); // 常量 batchSize：保存固定配置或一次性派生值
  let inserted = 0; // 常量 inserted：保存固定配置或一次性派生值

  // 循环体：逐项处理集合元素
  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize); // 常量 chunk：保存固定配置或一次性派生值
    const params = []; // 常量 params：保存固定配置或一次性派生值
    const tuples = chunk.map((row) => {
      const placeholders = columns.map((col) => {
        params.push(toParam(row[col])); // 执行当前业务步骤
        return `$${params.length}`; // 返回当前函数的处理结果
      }); // 代码块结束
      return `(${placeholders.join(', ')})`; // 返回当前函数的处理结果
    }); // 代码块结束

    const sql = // 常量 sql：保存固定配置或一次性派生值
      `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES ${tuples.join(', ')} ` + // 执行当前业务步骤
      'ON CONFLICT DO NOTHING'; // 执行当前业务步骤
    const result = await client.query(sql, params); // 常量 result：保存固定配置或一次性派生值
    inserted += result.rowCount ?? 0; // 执行当前业务步骤
  } // 代码块结束

  return inserted; // 返回当前函数的处理结果
} // 代码块结束

function printSummary() {
  console.log('\n[migrate] 表 | 源行数 | 写入 | 目标行数'); // 执行当前业务步骤
  // 循环体：逐项处理集合元素
  for (const item of SUMMARY) {
    console.log(`${item.table} | ${item.source} | ${item.inserted} | ${item.target}`); // 执行当前业务步骤
  } // 代码块结束
} // 代码块结束

main().catch((error) => {
  console.error('[migrate] 失败：', error); // 执行当前业务步骤
  process.exit(1); // 执行当前业务步骤
}); // 代码块结束
