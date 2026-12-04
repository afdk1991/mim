/**
 * 建号与 Mim ID 发号（D1 版）。
 *
 * 与 Node 版的关键差异：better-sqlite3 有同步 `db.transaction()`，可以在事务里"读游标 → 试探 → 写回"；
 * D1 没有交互式事务，因此这里把发号压缩成**单条原子 UPDATE ... RETURNING**：
 *   `UPDATE member_no_sequence SET next_no = next_no + 1 WHERE id = 1 RETURNING next_no - 1 AS no`
 * 并发请求各自拿到互不重复的号；命中靓号或已被人工占用时再原子推进一次，跳过即可（跳过的号不再回收）。
 */

import { AppError, uuidv7 } from '@mim/core-domain'; // 业务异常与时间有序主键
import { classifyPremiumNo } from './member-no.js'; // 靓号判定
import { exec, one } from './db.js'; // D1 异步助手
import type { Db } from './db.js'; // 数据库类型
import type { AuthUser } from './types.js'; // 用户视图类型

/** 用户行视图：鉴权字段 + 其余列按未知键读取，避免每个路由重复声明宽表 */
export type UserRowLike = AuthUser & { deletion_scheduled_at?: string | null } & Record<string, unknown>;

/** 号段起点与上限，与 Node 版 config.ts 保持一致 */
export const MEMBER_NO_START = 1; // 首个可发放号码
export const MEMBER_NO_MAX = 9_999_999_999; // 号码十进制上限
export const MEMBER_NO_SKIP_GUARD = 1_000_000; // 连续跳过次数护栏，防止规则写错死循环

/** 号码序号 → 对外字符串（不补零、不带前缀） */
export function formatMemberNo(seq: number): string {
  return String(seq); // 纯数字字符串，不做补零处理
} // 序号格式化函数结束

/** 确保发号器行存在：D1 首次写入前必须先有 id=1 的单行 */
async function ensureSequence(db: Db): Promise<void> {
  await exec(db, 'INSERT OR IGNORE INTO member_no_sequence (id, next_no) VALUES (1, ?)', [MEMBER_NO_START]); // 幂等建行
} // 游标行兜底函数结束

/** 原子分配一个未被占用、且非靓号的 Mim ID 号码 */
export async function allocateMemberNo(db: Db): Promise<string> {
  await ensureSequence(db); // 保证游标行存在
  let skipped = 0; // 连续跳过计数，规则写错时快速失败
  // 循环试探：每次原子推进游标，命中靓号/占用就继续下一号。
  while (true) {
    // 单条原子读改写：游标自增并回退本次取出的号码。
    const row = await one<{ no: number }>(
      db, // D1 句柄
      'UPDATE member_no_sequence SET next_no = next_no + 1 WHERE id = 1 RETURNING next_no - 1 AS no', // 单条原子读改写
    ); // 游标自增并回退本次号码
    const no = Number(row?.no ?? NaN); // D1 RETURNING 的列名即 AS 别名
    // 号码必须落在合法整数区间，否则视为号段耗尽。
    if (!Number.isInteger(no) || no < MEMBER_NO_START || no > MEMBER_NO_MAX) {
      throw new AppError('MEMBER_NO_EXHAUSTED', '会员编号号段已用完', { next: no, max: MEMBER_NO_MAX }); // 号段耗尽
    } // 号段越界判定结束
    // 靓号整段预留，不自动发放。
    if (classifyPremiumNo(no) !== null) {
      skipped += 1; // 靓号：跳过，不发放
    } else {
      // 人工授号可能已占用该号，落库前再查一次唯一占用。
      const taken = await one(db, 'SELECT 1 AS hit FROM users WHERE member_no = ?', [String(no)]); // 人工授号可能已占用
      if (!taken) return formatMemberNo(no); // 既非靓号又未占用，发放
      skipped += 1; // 已被占用，跳过继续
    } // 占用与靓号分流结束
    // 跳过次数超护栏说明规则或数据异常，直接报错避免空转。
    if (skipped > MEMBER_NO_SKIP_GUARD) {
      throw new AppError('MEMBER_NO_EXHAUSTED', '预留靓号跳过次数过多', { no, skipped }); // 防死循环
    } // 护栏判定结束
  } // 发号试探循环结束
} // 号码分配函数结束

/** 建号入参 */
export interface CreateUserInput {
  region: 'cn' | 'global'; // 地区
  display_name?: string; // 展示名
  locale?: string; // 语言
  timezone?: string; // 时区
  now: string; // 创建时间
} // 建号入参类型结束

/** 按地区给默认语言 */
export function defaultLocaleOf(region: 'cn' | 'global'): string {
  return region === 'cn' ? 'zh-CN' : 'en-US'; // 国内简体，海外英文
} // 默认语言函数结束

/** 按地区给默认时区 */
export function defaultTimezoneOf(region: 'cn' | 'global'): string {
  return region === 'cn' ? 'Asia/Shanghai' : 'UTC'; // 国内上海时区，海外 UTC
} // 默认时区函数结束

/** 读取完整用户行（含 member_no / deletion_scheduled_at） */
export async function readUser(db: Db, id: string): Promise<UserRowLike | null> {
  return one<UserRowLike>(db, 'SELECT * FROM users WHERE id = ?', [id]); // 按主键回读整行
} // 用户行回读函数结束

/** 创建用户并分配 Mim ID（只写 users，身份与凭据由调用方追加） */
export async function createUser(db: Db, input: CreateUserInput): Promise<UserRowLike> {
  const id = uuidv7(); // 时间有序主键
  const memberNo = await allocateMemberNo(db); // 先发号（D1 无法回滚已推进的游标，跳过即作废）
  // 写入 users 行：昵称裁剪到 64 字，语言/时区缺省按地区兜底。
  await exec(
    db, // D1 句柄
    `INSERT INTO users (id, member_no, region, status, display_name, locale, timezone, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`, // 固定 active 状态，其余列由入参填充
    [id, memberNo, input.region, (input.display_name ?? '').trim().slice(0, 64), input.locale ?? defaultLocaleOf(input.region), input.timezone ?? defaultTimezoneOf(input.region), input.now, input.now], // 入参与占位符一一绑定
  ); // 用户行写入结束
  const row = await readUser(db, id); // 回读真实落库结果
  if (!row) throw new AppError('INTERNAL_ERROR', '创建用户失败'); // 写入后读不到属数据层异常
  return row; // 返回落库后的用户视图
} // 用户创建函数结束

/** 历史用户缺号兜底：登录时发现 member_no 为空立即补发 */
export async function ensureMemberNo(
  db: Db, // D1 句柄
  row: UserRowLike, // 待检查的用户行
  now: string, // 补发回写时间戳
): Promise<UserRowLike> {
  if (row.member_no) return row; // 已有号码直接返回
  const memberNo = await allocateMemberNo(db); // 补发
  await exec(db, 'UPDATE users SET member_no = ?, updated_at = ? WHERE id = ?', [memberNo, now, row.id]); // 回写新号码
  return { ...row, member_no: memberNo }; // 返回更新后视图
} // 缺号兜底函数结束
