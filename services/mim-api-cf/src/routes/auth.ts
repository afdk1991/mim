/**
 * 账号鉴权（边缘运行时版）：验证码申请 / 验证码登录 / 口令登录 / 注册 / 刷新 / 登出 / 通道能力。
 *
 * 与 Node 版的差异（全部由运行时能力决定，不是口径变化）：
 *   1. 口令哈希改用 WebCrypto PBKDF2（bcrypt cost=10 会撞免费档 10ms CPU 上限）；
 *   2. 验证码摘要改用 SHA-256（验证码本身 5 分钟一次性、带尝试上限，不需要慢哈希）；
 *   3. 多表写入用 D1 `batch()`（单事务）替代 better-sqlite3 的 `db.transaction()`；
 *   4. 图形验证码默认关闭（边缘无第三方验证码供应商，开启会导致前端拿不到题）；开关仍走 MIM_CAPTCHA_MODE。
 */

import { Hono } from 'hono'; // 路由
import type { Context } from 'hono'; // 上下文类型
import { AppError, uuidv7 } from '@mim/core-domain'; // 业务异常与主键
import { // 合并导入：密码学与身份归一相关符号
  ACCESS_TTL_SECONDS, REFRESH_TTL_SECONDS, detectIdentityProvider, hashPassword, newOpaqueToken,
  normalizeIdentity, sha256Hex, signAccessToken, verifyPassword,
} from '../auth.js'; // 密码学与身份归一
import { batch, exec, one, stmt } from '../db.js'; // D1 助手
import { createUser, ensureMemberNo, readUser } from '../identity.js'; // 建号与发号
import type { UserRowLike } from '../identity.js'; // 用户行视图类型
import { isRegistrationEnabled, requireAuth } from '../middleware.js'; // 注册开关与强制鉴权
import type { AppEnv } from '../types.js'; // 上下文类型

export const authRouter = new Hono<AppEnv>(); // 边缘鉴权路由实例，后续各端点挂在其上

/** 验证码有效期 / 尝试上限 / 滑动窗口配额 / 锁定时长：与 Node 版 config.ts 同值 */
const CODE_TTL_SECONDS = 300; // 验证码存活 5 分钟，超时即失效
const CODE_MAX_ATTEMPTS = 5; // 单条验证码最多比对 5 次，超出按限流处理
const CODE_RATE_LIMIT = 5; // 同一身份在滑动窗口内最多申请 5 条验证码
const CODE_RATE_WINDOW_MINUTES = 10; // 配额滑动窗口为 10 分钟
const LOGIN_LOCK_AFTER_FAILURES = 5; // 账号维度连续失败 5 次进入锁定
const LOGIN_IP_LOCK_AFTER_FAILURES = 20; // 来源 IP 维度连续失败 20 次进入锁定
const LOGIN_LOCK_MINUTES = 15; // 锁定时长 15 分钟，到期自动解除

/** 当前时间（ISO-8601，UTC） */
function nowIso(): string {
  return new Date().toISOString(); // 统一以 UTC 时间戳落库，避免时区偏移导致比较失真
}

/** ISO 时间偏移秒数 */
function addSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString(); // 把基准时间按秒偏移后重新序列化为 ISO
}

/** 验证码摘要：大写归一后取 SHA-256 */
async function hashCodeQuick(code: string): Promise<string> {
  return `sha256$${await sha256Hex(code.trim().toUpperCase())}`; // 加前缀标识摘要算法，便于区分旧 bcrypt 格式
}

/** 校验验证码摘要：兼容 sha256$ 前缀；存量 bcrypt 摘要无法在边缘验算，按失败处理 */
async function verifyCodeQuick(code: string, stored: string): Promise<boolean> {
  if (!stored.startsWith('sha256$')) return false; // 旧 bcrypt 摘要：边缘不验算
  return (await sha256Hex(code.trim().toUpperCase())) === stored.slice(7); // 定长摘要比较，去掉前缀后逐位比对
}

/** 请求体解析：不是对象一律 400 */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null); // 非法 JSON 归一为 400
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象'); // 数组与非对象都不作为载荷
  return raw as unknown as Record<string, unknown>; // 类型收窄为键值对象供后续字段读取
}

/** 读字符串字段；required 为真时空串也报错 */
function str(body: Record<string, unknown>, key: string, opts: { required?: boolean; max?: number } = {}): string {
  const value = body[key]; // 取出原始字段值，可能为 undefined / null / 非字符串
  if (value === undefined || value === null) {
    if (opts.required) throw new AppError('VALIDATION_FAILED', `缺少字段：${key}`, { field: key }); // 必填字段缺失直接 400
    return ''; // 选填字段缺省回落空串
  }
  if (typeof value !== 'string') throw new AppError('VALIDATION_FAILED', `字段类型必须是字符串：${key}`, { field: key }); // 类型不符拒绝，避免后续 trim 报错
  const trimmed = value.trim(); // 去首尾空白后再判空与截断
  if (opts.required && !trimmed) throw new AppError('VALIDATION_FAILED', `字段不能为空：${key}`, { field: key }); // 必填字段不允许纯空白
  return opts.max ? trimmed.slice(0, opts.max) : trimmed; // 超长字段按上限截断，防止库内越界
}

/** 读地区字段：只接受 cn / global */
function regionOf(body: Record<string, unknown>): 'cn' | 'global' {
  const value = str(body, 'region', { required: true }); // 地区为必填字符串
  if (value !== 'cn' && value !== 'global') throw new AppError('VALIDATION_FAILED', '地区必须是 cn 或 global', { field: 'region' }); // 其余取值视为非法
  return value; // 归一到合法联合类型
}

/** 读可选设备对象 */
function deviceOf(body: Record<string, unknown>): { platform: string; name?: string } | undefined {
  const raw = body.device; // 原始设备字段，可能缺省或类型不符
  if (!raw || typeof raw !== 'object') return undefined; // 非对象设备信息直接忽略
  const platform = String((raw as unknown as Record<string, unknown>).platform ?? '').trim().slice(0, 32); // 平台名截断到 32 字符
  if (!platform) return undefined; // 平台为空则不记录设备
  const name = String((raw as unknown as Record<string, unknown>).name ?? '').trim().slice(0, 64); // 设备名截断到 64 字符
  return { platform, name }; // 组装设备片段，供登录收尾写入 devices 表
}

/** 对外用户视图：字段与 Node 版 userPayload 一致 */
function userPayload(row: Record<string, unknown>) {
  return { // 只向下发公开字段，内部敏感列不包含在内
    id: row.id, // 用户主键
    member_no: row.member_no, // 对外纯数字编号
    region: row.region, // 所属地区
    status: row.status, // 账号状态
    display_name: row.display_name, // 展示名
    is_guest: row.is_guest === 1, // 访客标记：库内 0/1 归一为布尔
    locale: row.locale, // 语言偏好
    timezone: row.timezone, // 时区
    deletion_scheduled_at: row.deletion_scheduled_at ?? null, // 注销预约时间，缺省补 null
  };
}

/** 创建会话并签发双令牌：刷新令牌只存摘要 */
async function createSession(c: Context<AppEnv>, user: UserRowLike, deviceId: string | null) {
  const now = nowIso(); // 会话创建基准时间
  const refreshToken = newOpaqueToken(); // 明文只返回一次
  await exec( // 写入会话记录，刷新令牌仅落哈希摘要
    c.env.MIM_DB as never,
    `INSERT INTO sessions (id, user_id, refresh_token_hash, device_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [uuidv7(), user.id, await sha256Hex(refreshToken), deviceId, addSeconds(now, REFRESH_TTL_SECONDS), now],
  );
  return { // 返回访问令牌与刷新令牌，access 令牌按 TTL 过期
    token_type: 'Bearer', // 令牌类型固定为 Bearer
    access_token: await signAccessToken(String(user.id), String(user.region), String(c.env.MIM_JWT_SECRET ?? '')), // 用 JWT 私钥签发访问令牌
    refresh_token: refreshToken, // 明文刷新令牌仅此一次下发
    expires_in: ACCESS_TTL_SECONDS, // 访问令牌有效期（秒）
  };
}

/** 登录收尾：可选记录设备 + 签发令牌 + 用户视图 */
async function finishLogin(c: Context<AppEnv>, user: UserRowLike, device: { platform: string; name?: string } | undefined) {
  let deviceId: string | null = null; // 默认不关联设备
  if (device) { // 客户端提供设备信息时落一条设备记录
    deviceId = uuidv7(); // 设备记录主键
    const now = nowIso(); // 设备首次出现时间
    await exec(c.env.MIM_DB, 'INSERT INTO devices (id, user_id, platform, name, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      deviceId, user.id, device.platform, device.name ?? '', now, now,
    ]);
  }
  const tokens = await createSession(c, user, deviceId); // 签发双令牌并建会话
  return { ...tokens, user: userPayload(user) }; // 令牌与用户公开视图合并返回
}

/** 账号维度失败键 */
function failureKey(region: string, identifier: string): string {
  return `${region}:${identifier}`; // 地区 + 标识拼键，避免跨地区同号混计失败次数
}

/** 来源 IP 维度失败键 */
function ipFailureKey(ip: string): string {
  return `#ip:${ip}`; // 加 # 前缀与账号键区分，专用于 IP 维度限流
}

/** 取来源 IP：Cloudflare 固定注入 CF-Connecting-IP，客户端伪造无效 */
function clientIp(c: { req: { header: (k: string) => string | undefined } }): string {
  return c.req.header('cf-connecting-ip') ?? 'unknown'; // 直取边缘注入的真实连接 IP，缺失时兜底 unknown
}

/** 登录前检查锁定状态（账号 + IP 两个维度） */
async function assertNotLocked(c: Context<AppEnv>, keys: string[], now: string): Promise<void> {
  for (const key of keys) { // 逐维度核查是否处于锁定期
    const row = await one<{ locked_until: string | null }>(c.env.MIM_DB, 'SELECT locked_until FROM login_failures WHERE identifier = ?', [key]);
    if (row?.locked_until && Date.parse(row.locked_until) > Date.parse(now)) { // 锁定截止时间晚于当前时间才算仍在锁定
      throw new AppError('AUTH_ACCOUNT_LOCKED', '失败次数过多，请稍后再试', { locked_until: row.locked_until }); // 命中任一维度锁定即拒绝
    }
  }
}

/** 记录一次失败并在达到阈值时写锁定截止时间 */
async function recordFailure(c: Context<AppEnv>, key: string, region: string, now: string, threshold = LOGIN_LOCK_AFTER_FAILURES): Promise<void> {
  const row = await one<{ failures: number }>(c.env.MIM_DB, 'SELECT failures FROM login_failures WHERE identifier = ?', [key]); // 取当前累计失败次数
  const failures = Number(row?.failures ?? 0) + 1; // 缺省按 0 起算，本次 +1
  const lockedUntil = failures >= threshold ? addSeconds(now, LOGIN_LOCK_MINUTES * 60) : null; // 达到阈值才写锁定截止，否则不锁定
  await exec( // upsert 失败计数行，冲突时以本次值覆盖
    c.env.MIM_DB,
    `INSERT INTO login_failures (identifier, region, failures, locked_until, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(identifier) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
    [key, region, failures, lockedUntil, now],
  );
}

/** 成功后清零账号与 IP 两个维度的失败计数 */
async function clearFailures(c: Context<AppEnv>, keys: string[]): Promise<void> {
  if (keys.length === 0) return; // 无键时无需清理
  const placeholders = keys.map(() => '?').join(', '); // 按键数量生成占位符
  await exec(c.env.MIM_DB, `DELETE FROM login_failures WHERE identifier IN (${placeholders})`, keys); // 删除相关失败行，解除累计锁定
}

/** 校验并消费图形验证码（captchas 表一次性；未开启时直接放行） */
async function consumeCaptcha(c: Context<AppEnv>, id: string, answer: string): Promise<boolean> {
  const row = await one<{ answer_hash: string; expires_at: string; used_at: string | null }>(c.env.MIM_DB, 'SELECT answer_hash, expires_at, used_at FROM captchas WHERE id = ?', [id]); // 按题 id 取验证码记录
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return false; // 不存在 / 已消费 / 已过期均视为失败
  if (row.answer_hash !== await hashCodeQuick(answer)) return false; // 摘要不符拒绝
  await exec(c.env.MIM_DB, 'UPDATE captchas SET used_at = ? WHERE id = ?', [nowIso(), id]); // 命中即标记已用，保证一次性
  return true; // 校验通过
}

/** 验证码场景是否强制：边缘默认 off，显式开启时全部场景要求 */
function captchaRequired(env: Record<string, unknown>): boolean {
  const mode = String(env.MIM_CAPTCHA_MODE ?? 'off').trim().toLowerCase(); // 读开关并归一为小写
  return mode !== 'off' && mode !== ''; // 非 off 且非空才视为开启
}

// ---------- POST /auth/code：申请短信 / 邮件验证码 ----------

authRouter.post('/auth/code', async (c) => {
  const body = await bodyOf(c); // 解析并校验 JSON 对象
  const region = regionOf(body); // 读取并校验地区
  const provider = str(body, 'provider', { required: true }); // 通道必填
  if (provider !== 'phone' && provider !== 'email') throw new AppError('VALIDATION_FAILED', '通道必须是 phone 或 email', { field: 'provider' }); // 只允许手机 / 邮件两类
  const identity = normalizeIdentity(region, provider, str(body, 'identifier', { required: true })); // 归一化
  if (captchaRequired(c.env)) { // 开启图形验证码时先校验题
    const ok = await consumeCaptcha(c, str(body, 'captcha_id'), str(body, 'captcha_code'));
    if (!ok) throw new AppError('AUTH_CODE_INVALID', '图形验证码错误或已过期'); // 题图不通过拒绝发码
  }
  const now = nowIso(); // 本次请求基准时间
  const windowStart = addSeconds(now, -CODE_RATE_WINDOW_MINUTES * 60); // 滑动窗口起点
  const recent = await one<{ n: number }>( // 统计窗口内已申请条数，用于配额判定
    c.env.MIM_DB,
    `SELECT COUNT(*) AS n FROM verification_codes WHERE region = ? AND provider = ? AND identifier = ? AND created_at >= ?`,
    [region, identity.provider, identity.identifier, windowStart],
  );
  if (Number(recent?.n ?? 0) >= CODE_RATE_LIMIT) { // 超出窗口配额限流
    throw new AppError('AUTH_CODE_RATE_LIMITED', '验证码请求过于频繁，请稍后再试', { retry_after_seconds: CODE_RATE_WINDOW_MINUTES * 60 });
  }
  // 边缘运行时尚未接入短信 / 邮件供应商：生产环境必须显式失败，绝不把验证码明文回给客户端
  if (String(c.env.MIM_APP_ENV ?? 'production') === 'production') {
    throw new AppError('AUTH_CHANNEL_NOT_CONFIGURED', 'verification channel is not configured in production', {
      identifier: identity.identifier, provider: identity.provider,
    });
  }
  const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'); // 仅开发环境下发：生成 6 位随机数字码
  await exec( // 落库验证码摘要，尝试次数从 0 起
    c.env.MIM_DB,
    `INSERT INTO verification_codes (id, region, provider, identifier, code_hash, attempts, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    [uuidv7(), region, identity.provider, identity.identifier, await hashCodeQuick(code), addSeconds(now, CODE_TTL_SECONDS), now],
  );
  return c.json({ delivery: 'dev', dev_code: code, identifier: identity.identifier, provider: identity.provider, expires_in: CODE_TTL_SECONDS }, 201); // 开发态把明文码随响应返回
});

// ---------- POST /auth/login：验证码登录（首次登录自动建号） ----------

authRouter.post('/auth/login', async (c) => {
  const body = await bodyOf(c); // 解析载荷
  const region = regionOf(body); // 校验地区
  const provider = str(body, 'provider', { required: true }); // 读取通道
  const identity = normalizeIdentity(region, provider, str(body, 'identifier', { required: true })); // 归一身份标识
  const code = str(body, 'code', { required: true }); // 用户填写的验证码
  const now = nowIso(); // 本次登录基准时间
  const key = failureKey(region, identity.identifier); // 账号维度失败键
  const ipKey = ipFailureKey(clientIp(c)); // IP 维度失败键
  await assertNotLocked(c, [key, ipKey], now); // 登录前先过锁定检查

  const row = await one<{ id: string; code_hash: string; attempts: number; expires_at: string }>( // 取该身份最新一条未消费验证码
    c.env.MIM_DB,
    `SELECT id, code_hash, attempts, expires_at FROM verification_codes
      WHERE region = ? AND provider = ? AND identifier = ? AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [region, identity.provider, identity.identifier],
  );
  if (!row) throw new AppError('AUTH_CODE_INVALID', '验证码不正确'); // 无可用验证码按错误处理，避免区分「未发码」
  if (Date.parse(row.expires_at) <= Date.parse(now)) throw new AppError('AUTH_CODE_EXPIRED', '验证码已过期'); // 过期单独提示
  if (Number(row.attempts) >= CODE_MAX_ATTEMPTS) throw new AppError('AUTH_CODE_RATE_LIMITED', '验证码尝试次数已用完'); // 超尝试次数限流
  if (!(await verifyCodeQuick(code, row.code_hash))) { // 摘要不符计入失败
    await exec(c.env.MIM_DB, 'UPDATE verification_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]); // 该验证码尝试次数 +1
    await recordFailure(c, key, region, now); // 账号维度记一次失败
    await recordFailure(c, ipKey, '#ip', now, LOGIN_IP_LOCK_AFTER_FAILURES); // IP 维度记一次失败
    throw new AppError('AUTH_CODE_INVALID', '验证码不正确'); // 提示码错误
  }
  await exec(c.env.MIM_DB, 'UPDATE verification_codes SET consumed_at = ? WHERE id = ?', [now, row.id]); // 校验通过标记已消费，防止重放
  await clearFailures(c, [key, ipKey]); // 登录成功清零双维度失败计数

  const existing = await one<{ user_id: string }>(c.env.MIM_DB, 'SELECT user_id FROM identities WHERE region = ? AND provider = ? AND identifier = ?', [region, identity.provider, identity.identifier]); // 查该身份是否已绑定用户
  let user: UserRowLike | null;
  if (existing) { // 已有账号：读取并校验状态
    const found = await readUser(c.env.MIM_DB, existing.user_id);
    if (!found) throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在'); // 身份指向的用户行缺失
    if (found.status === 'deleted') throw new AppError('AUTH_UNAUTHORIZED', '账号已被注销'); // 已注销账号禁止登录
    user = await ensureMemberNo(c.env.MIM_DB, found, now); // 补齐编号后再签发
  } else { // 无账号：首登自动建号
    if (!isRegistrationEnabled(c.env)) throw new AppError('AUTH_REGISTER_DISABLED', '注册已关闭'); // 首登建号同样受开关约束
    user = await createUser(c.env.MIM_DB, { region, now }); // 创建用户行并分配编号
    await exec(c.env.MIM_DB, `INSERT INTO identities (id, user_id, region, provider, identifier, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      uuidv7(), user.id, region, identity.provider, identity.identifier, now,
    ]);
  }
  return c.json(await finishLogin(c, user, deviceOf(body))); // 收尾：记设备、签令牌、回用户视图
});

// ---------- GET /auth/channels：公开能力查询 ----------

authRouter.get('/auth/channels', async (c) => {
  const flags = await one<{ value: string }>(c.env.MIM_DB, "SELECT value FROM site_settings WHERE key = 'options'"); // 读站点选项 JSON
  let options: Record<string, unknown> = {}; // 缺省空选项
  try {
    options = flags?.value ? (JSON.parse(flags.value) as unknown as Record<string, unknown>) : {}; // 解析选项快照
  } catch {
    options = {}; // 脏数据按默认
  }
  const passwordSwitch = options.password_login_switch !== false; // 口令登录开关，缺省视为开
  const registrationSwitch = options.registration_switch !== false; // 注册开关，缺省视为开
  const hasPassword = await one(c.env.MIM_DB, "SELECT 1 AS hit FROM credentials WHERE kind = 'password' LIMIT 1"); // 探测是否存在口令凭据
  return c.json({
    sms: false, // 边缘未接短信供应商
    email: false, // 边缘未接邮件供应商
    password: passwordSwitch && Boolean(hasPassword), // 口令登录需开关开启且库内确有口令用户
    oauth: options.oauth_login_switch !== false, // 第三方登录开关，缺省开
    register: isRegistrationEnabled(c.env) && registrationSwitch, // 注册受环境开关与站点开关双重约束
  });
});

// ---------- POST /auth/register：账号 + 口令自助注册（开关关闭时硬拒） ----------

authRouter.post('/auth/register', async (c) => {
  if (!isRegistrationEnabled(c.env)) throw new AppError('AUTH_REGISTER_DISABLED', '注册已关闭'); // 环境开关关闭时直接拒绝
  const body = await bodyOf(c); // 解析载荷
  const region = regionOf(body); // 校验地区
  const provider = str(body, 'provider') || (region === 'cn' ? 'phone' : 'email'); // 未显式指定时按地区回落默认通道
  const identity = normalizeIdentity(region, provider, str(body, 'identifier', { required: true })); // 归一身份标识
  const password = str(body, 'password', { required: true, max: 200 }); // 读取口令并限长
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) { // 强度校验：≥8 位且含字母与数字
    throw new AppError('VALIDATION_FAILED', '密码至少 8 位且需同时包含字母和数字', { field: 'password' });
  }
  const exists = await one(c.env.MIM_DB, 'SELECT user_id FROM identities WHERE region = ? AND provider = ? AND identifier = ?', [region, identity.provider, identity.identifier]); // 查重身份
  if (exists) throw new AppError('AUTH_IDENTITY_EXISTS', '该账号已注册', { field: 'identifier' }); // 已注册拒绝重复

  const now = nowIso(); // 注册基准时间
  const memberNo = await createUser(c.env.MIM_DB, { region, display_name: str(body, 'display_name', { max: 64 }), now }); // 发号 + 建用户
  const passwordHash = await hashPassword(password); // PBKDF2，原生实现约数毫秒
  // 身份与凭据用同一个 batch 原子写入；任一失败整批回滚（用户行已建，但缺身份即无可用账号，属可接受的中间态）
  await batch(c.env.MIM_DB, [
    stmt(c.env.MIM_DB, 'INSERT INTO identities (id, user_id, region, provider, identifier, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      uuidv7(), memberNo.id, region, identity.provider, identity.identifier, now,
    ]),
    stmt(c.env.MIM_DB, 'INSERT INTO credentials (id, user_id, kind, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
      uuidv7(), memberNo.id, 'password', passwordHash, now,
    ]),
  ]);
  const user = await readUser(c.env.MIM_DB, String(memberNo.id)); // 回读用户行供签发
  return c.json(await finishLogin(c, (user ?? memberNo), deviceOf(body)), 201); // 注册成功直接登录态返回
});

// ---------- POST /auth/password：账号口令登录 ----------

authRouter.post('/auth/password', async (c) => {
  const body = await bodyOf(c); // 解析载荷
  const region = regionOf(body); // 校验地区
  const providerRaw = str(body, 'provider'); // 通道可缺省
  const identifierRaw = str(body, 'identifier', { required: true }); // 登录标识必填
  const provider = providerRaw || detectIdentityProvider(identifierRaw); // 缺省时按标识形态自动判通道
  const identity = normalizeIdentity(region, provider, identifierRaw); // 归一身份
  const password = str(body, 'password', { required: true, max: 200 }); // 读取口令
  const now = nowIso(); // 本次登录基准时间
  const key = failureKey(region, identifierRaw); // 账号失败键
  const ipKey = ipFailureKey(clientIp(c)); // IP 失败键
  await assertNotLocked(c, [key, ipKey], now); // 登录前锁定检查

  const account = await one<{ user_id: string }>(c.env.MIM_DB, 'SELECT user_id FROM identities WHERE region = ? AND provider = ? AND identifier = ?', [region, identity.provider, identity.identifier]); // 按身份查绑定用户
  const credential = account ? await one<{ secret_hash: string }>(c.env.MIM_DB, "SELECT secret_hash FROM credentials WHERE user_id = ? AND kind = 'password'", [account.user_id]) : null; // 取口令哈希，无账号则为空

  let ok = false; // 校验结果默认失败
  if (account && credential) { // 账号与凭据都存在才验算
    const result = await verifyPassword(password, credential.secret_hash); // 按哈希方案验签
    if (result.scheme === 'bcrypt') { // 旧 bcrypt 格式边缘无法验算，显式报不可用
      throw new AppError('FEATURE_NOT_AVAILABLE', '该账号口令为 bcrypt 旧格式，边缘运行时无法验算；请在 Node 侧迁移或重置口令', { channel: 'password' });
    }
    ok = result.ok; // 记录验签是否通过
    if (ok) { // 在线迁移：迭代次数低于当前目标时，登录成功后用新格式重写同一账号的口令哈希
      const { needsRehash, hashPassword: rehash } = await import('../auth.js'); // 动态导入避免循环依赖
      if (needsRehash(credential.secret_hash)) { // 哈希强度落后于当前参数才重写
        await exec(c.env.MIM_DB, "UPDATE credentials SET secret_hash = ? WHERE user_id = ? AND kind = 'password'", [await rehash(password), account.user_id]); // 用新参数覆盖旧哈希
      }
    }
  }
  if (!ok) { // 验签失败：双维度记失败并拒绝
    await recordFailure(c, key, region, now); // 账号维度失败 +1
    await recordFailure(c, ipKey, '#ip', now, LOGIN_IP_LOCK_AFTER_FAILURES); // IP 维度失败 +1
    throw new AppError('AUTH_PASSWORD_INVALID', '密码不正确'); // 统一提示口令错误，不暴露账号是否存在
  }
  await clearFailures(c, [key, ipKey]); // 成功清零失败计数

  const user = await readUser(c.env.MIM_DB, account!.user_id); // 回读用户行，account 已由 ok 路径保证存在
  if (!user || user.status === 'deleted') throw new AppError('AUTH_UNAUTHORIZED', '账号不可用'); // 缺失或已注销拒绝登录
  return c.json(await finishLogin(c, user, deviceOf(body))); // 收尾签发令牌
});

// ---------- POST /auth/refresh：刷新令牌轮换 ----------

authRouter.post('/auth/refresh', async (c) => {
  const body = await bodyOf(c); // 解析载荷
  const refreshToken = str(body, 'refresh_token', { required: true }); // 刷新令牌必填
  const now = nowIso(); // 轮换基准时间
  const session = await one<{ id: string; user_id: string; device_id: string | null; expires_at: string; revoked_at: string | null }>( // 按摘要查会话
    c.env.MIM_DB, 'SELECT * FROM sessions WHERE refresh_token_hash = ?', [await sha256Hex(refreshToken)],
  );
  if (!session || session.revoked_at || Date.parse(session.expires_at) <= Date.parse(now)) { // 不存在 / 已吊销 / 已过期均视为失效
    throw new AppError('AUTH_REFRESH_INVALID', '刷新令牌已失效或过期');
  }
  const user = await readUser(c.env.MIM_DB, session.user_id); // 回读会话对应用户
  if (!user || user.status === 'deleted') throw new AppError('AUTH_REFRESH_INVALID', '账号不可用'); // 用户不可用则令牌同样失效
  await exec(c.env.MIM_DB, 'UPDATE sessions SET revoked_at = ? WHERE id = ?', [now, session.id]); // 轮换：旧会话立即吊销
  const tokens = await createSession(c, user, session.device_id); // 基于原设备签发新双令牌
  return c.json({ ...tokens, user: userPayload(user) }); // 新令牌与用户视图返回
});

// ---------- POST /auth/logout：吊销指定刷新令牌 ----------

authRouter.post('/auth/logout', requireAuth, async (c) => {
  const body = await bodyOf(c); // 解析载荷
  const refreshToken = str(body, 'refresh_token', { required: true }); // 待吊销的刷新令牌
  const user = c.get('user')!; // 已由 requireAuth 中间件注入当前用户
  await exec(c.env.MIM_DB, 'UPDATE sessions SET revoked_at = ? WHERE refresh_token_hash = ? AND user_id = ?', [nowIso(), await sha256Hex(refreshToken), user.id]); // 仅吊销本人名下匹配会话
  return c.json({ ok: true }); // 登出成功响应
});
