// 个人中心：资料读取与局部更新、注销申请/撤销、本人数据导出（D1 异步版）
// 契约与 Node 版 services/mim-api/src/routes/me.ts 对齐：GET/PATCH /me、POST /me/deletion|cancel-deletion、GET /me/export
import { Hono } from 'hono'; // 路由容器
import type { Context } from 'hono'; // 上下文类型
import { exec, one, many, type Db } from '../db.js'; // D1 异步助手
import type { AppEnv, AuthUser, Bindings } from '../types.js'; // 绑定与用户视图

type Row = Record<string, unknown>; // 宽表行视图

/** 冷静期天数：MIM_DELETION_GRACE_DAYS，缺省 7，钳到 1–365 */
function graceDays(env: Bindings): number {
  const raw = Number(env.MIM_DELETION_GRACE_DAYS); // 读取环境配置
  if (!Number.isFinite(raw)) return 7; // 缺省 7 天
  return Math.min(365, Math.max(1, Math.trunc(raw))); // 截断小数并夹在 1–365 区间
}

/** 日期加法（UTC，YYYY-MM-DDTHH:mm:ss.sssZ 同形），与 Node 版 addDays 口径一致 */
function addDays(iso: string, days: number): string {
  const base = new Date(iso).getTime(); // 基准时间戳
  return new Date(base + days * 86400000).toISOString(); // 按天叠加毫秒后重新序列化为 ISO
}

/** 对外用户视图：只暴露安全字段，敏感列不出库 */
function publicUser(row: Row, grace: number) {
  return { // 公开字段投影，口令 / 哈希等内部列不包含
    id: row.id, // 用户主键
    member_no: row.member_no, // 对外纯数字编号
    region: row.region, // 所属地区
    status: row.status, // 账号状态
    display_name: row.display_name, // 展示名
    locale: row.locale, // 语言偏好
    timezone: row.timezone, // 时区
    is_guest: row.is_guest === 1, // 访客标记归一为布尔
    deletion_scheduled_at: row.deletion_scheduled_at, // 注销预约时间
    deletion_grace_days: grace, // 当前冷静期天数
  };
}

/** 读取当前用户（回库取最新，避免令牌快照过期） */
async function readCurrentUser(db: Db, userId: string): Promise<Row> {
  const rows = await many<Row>( // 按主键查用户行
    db,
    `SELECT id, member_no, region, status, display_name, locale, timezone, is_guest,
            deletion_scheduled_at, created_at
       FROM users WHERE id = ?`,
    [userId],
  );
  return rows[0] ?? {}; // 缺省返回空对象，供下游做容错判断
}

/** 解析请求体：JSON 非法则抛 400 */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json(); // 读取 JSON
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>; // 对象即接受
  } catch {
    // 落到下方统一报错
  }
  throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'VALIDATION_FAILED' }); // 非对象 / 非法 JSON 统一 400
}

const LOCALES = ['zh-CN', 'en-US']; // 允许的语言码，其余取值拒绝

export const meRouter = new Hono<AppEnv>(); // 个人中心路由实例

/** GET /me：当前登录用户资料 */
meRouter.get('/me', async (c) => {
  const user = c.get('user') as AuthUser; // 门禁已保证登录
  const row = await readCurrentUser(c.env.MIM_DB, user.id); // 回库取最新
  return c.json({ user: publicUser(row, graceDays(c.env)) }); // 投影为公开字段后返回
});

/** PATCH /me：局部更新昵称 / 语言 / 时区 */
meRouter.patch('/me', async (c) => {
  const user = c.get('user') as AuthUser; // 当前登录用户
  const body = await bodyOf(c); // 解析并校验请求体
  const sets: string[] = []; // 动态 SET 片段，按出现字段拼装
  const values: unknown[] = []; // 与 SET 占位符一一对应的参数
  if (body.display_name !== undefined) { // 传了昵称才参与更新
    const name = String(body.display_name).trim(); // 去空白后校验长度
    if (name.length < 1 || name.length > 40) { // 昵称长度夹在 1–40
      throw Object.assign(new Error('昵称长度需在 1–40 之间'), { status: 400, code: 'VALIDATION_FAILED' });
    }
    sets.push('display_name = ?'); // 占位符防注入
    values.push(name); // 绑定昵称值
  }
  if (body.locale !== undefined) { // 传了语言码才参与更新
    if (!LOCALES.includes(String(body.locale))) { // 只接受白名单语言码
      throw Object.assign(new Error('语言码不受支持'), { status: 400, code: 'VALIDATION_FAILED' });
    }
    sets.push('locale = ?'); // 拼装语言字段
    values.push(String(body.locale)); // 绑定语言码
  }
  if (body.timezone !== undefined) { // 传了时区才参与更新
    const tz = String(body.timezone); // 取时区字符串
    if (tz.length > 64) { // 时区值限长，避免库内越界
      throw Object.assign(new Error('时区值过长'), { status: 400, code: 'VALIDATION_FAILED' });
    }
    sets.push('timezone = ?'); // 拼装时区字段
    values.push(tz); // 绑定时区值
  }
  if (sets.length === 0) { // 没有任何可更新字段则拒绝空补丁
    throw Object.assign(new Error('没有可更新的字段'), { status: 400, code: 'VALIDATION_FAILED' });
  }
  const now = new Date().toISOString(); // 本次变更基准时间
  sets.push('updated_at = ?'); // 任何变更都刷新修改时间
  values.push(now, user.id); // 追加时间戳与当前用户主键作为 WHERE 参数
  await exec(c.env.MIM_DB, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, values); // 按动态 SET 执行局部更新
  const row = await readCurrentUser(c.env.MIM_DB, user.id); // 回查保证响应与落库一致
  return c.json({
    user: { // 回传更新后的公开字段
      id: row.id, // 用户主键
      member_no: row.member_no, // 编号
      region: row.region, // 地区
      status: row.status, // 状态
      display_name: row.display_name, // 昵称
      locale: row.locale, // 语言
      timezone: row.timezone, // 时区
    },
  });
});

/** POST /me/deletion：发起注销（进入冷静期，幂等） */
meRouter.post('/me/deletion', async (c) => {
  const user = c.get('user') as AuthUser; // 当前登录用户
  const grace = graceDays(c.env); // 读取冷静期天数
  const now = new Date().toISOString(); // 发起时间基准
  const row = await readCurrentUser(c.env.MIM_DB, user.id); // 回查当前状态
  if (row.status === 'pending_deletion') { // 已在冷静期则幂等回显，不重复改时间
    return c.json({ status: 'pending_deletion', deletion_scheduled_at: row.deletion_scheduled_at, grace_days: grace }); // 幂等回显
  }
  const scheduledAt = addDays(now, grace); // 计算冷静期截止时间
  await exec( // 置为待注销并写入预约时间
    c.env.MIM_DB,
    `UPDATE users SET status = 'pending_deletion', deletion_scheduled_at = ?, updated_at = ? WHERE id = ?`,
    [scheduledAt, now, user.id],
  );
  return c.json({ status: 'pending_deletion', deletion_scheduled_at: scheduledAt, grace_days: grace }); // 返回本次预约结果
});

/** POST /me/cancel-deletion：撤销注销 */
meRouter.post('/me/cancel-deletion', async (c) => {
  const user = c.get('user') as AuthUser; // 当前登录用户
  const row = await readCurrentUser(c.env.MIM_DB, user.id); // 回查当前状态
  if (row.status !== 'pending_deletion') { // 非待注销状态则幂等回显
    return c.json({ status: row.status, deletion_scheduled_at: row.deletion_scheduled_at ?? null }); // 幂等回显
  }
  const now = new Date().toISOString(); // 撤销时间基准
  await exec( // 恢复激活并清空预约时间
    c.env.MIM_DB,
    `UPDATE users SET status = 'active', deletion_scheduled_at = NULL, updated_at = ? WHERE id = ?`,
    [now, user.id],
  );
  return c.json({ status: 'active', deletion_scheduled_at: null }); // 返回已恢复状态
});

/** 标识脱敏：保留首尾，中间打码（导出包不落完整手机号/邮箱） */
function maskIdentifier(value: string): string {
  if (value.length <= 4) return value; // 过短标识不打码，避免丢失可读性
  if (value.includes('@')) { // 邮箱单独处理：保留首字符与域名
    const [name, domain] = value.split('@');
    return `${name.slice(0, 1)}***@${domain}`; // 邮箱前缀只留首字符
  }
  return `${value.slice(0, 3)}***${value.slice(-2)}`; // 手机号类保留前 3 后 2
}

/** GET /me/export：本人数据只读快照，按数据域分组 */
meRouter.get('/me/export', async (c) => {
  const user = c.get('user') as AuthUser; // 当前登录用户
  const db = c.env.MIM_DB; // D1 句柄
  const row = await readCurrentUser(db, user.id); // 回查账号资料
  const grace = graceDays(c.env); // 冷静期天数
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // 导出日期串（YYYYMMDD），供文件名使用
  const section = (key: string, label: string, rows: Row[]) => ({ key, label, count: rows.length, rows }); // 分组装配：键名 / 标题 / 条数 / 行数据

  const identities = (await many<Row>(db, 'SELECT provider, region, identifier, created_at FROM identities WHERE user_id = ? ORDER BY created_at', [user.id]))
    .map((r) => ({ ...r, identifier: maskIdentifier(String(r.identifier ?? '')) })); // 标识脱敏后入包
  const sessions = await many<Row>(db, 'SELECT device_id, expires_at, created_at FROM sessions WHERE user_id = ? ORDER BY created_at', [user.id]); // 不含 refresh 哈希
  const devices = await many<Row>(db, 'SELECT platform, name, last_seen_at, created_at FROM devices WHERE user_id = ? ORDER BY created_at', [user.id]); // 设备记录分组
  const wallets = await many<Row>(db, 'SELECT currency, balance_cents, updated_at FROM wallets WHERE user_id = ?', [user.id]); // 钱包余额分组
  const points = await many<Row>(db, 'SELECT balance, updated_at FROM point_accounts WHERE user_id = ?', [user.id]).catch(() => [] as Row[]); // 老库可能无该表，容忍缺省

  return c.json({
    generated_at: new Date().toISOString(), // 快照生成时间
    user: publicUser(row, grace), // 账号资料分组
    deletion_grace_days: grace, // 冷静期天数
    sections: [ // 各数据域分组按固定顺序列出
      section('profile', '账号资料', [publicUser(row, grace)]),
      section('identities', '登录身份', identities),
      section('sessions', '会话', sessions),
      section('devices', '设备', devices),
      section('wallets', '钱包', wallets),
      section('points', '积分', points),
    ],
    filename_hint: `mim-export-${user.id}-${today}.json`, // 前端下载文件名提示
  });
});

/** 供路由层复用的单行读取（避免重复声明宽表） */
export async function readMe(db: Db, id: string) {
  return one<Row>(db, 'SELECT * FROM users WHERE id = ?', [id]); // 按主键取单行用户
}
