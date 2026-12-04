/**
 * 边缘运行时鉴权密码学：WebCrypto 版 JWT（HS256）与口令哈希（PBKDF2-SHA256）。
 *
 * 为什么不用 Node 版那套：
 *   - `jsonwebtoken` 依赖 Node 的 crypto / stream，Workers 无 Node 运行时（开 nodejs_compat 也会拖大包）；
 *   - `bcryptjs` cost=10 是纯 JS 的几十毫秒计算，免费 Workers 单请求 CPU 上限 10ms，登录会被直接掐断。
 * 因此这里用平台原生 WebCrypto：HMAC 与 PBKDF2 都是原生实现，CPU 计费远低于同等强度的 JS 实现。
 */

import { AppError } from '@mim/core-domain'; // 统一错误码：令牌失效 / 口令错误 / 参数非法

/** 访问令牌有效期（秒），与 Node 版 config.ts 的 ACCESS_TTL_SECONDS 保持一致 */
export const ACCESS_TTL_SECONDS = 900;
/** 刷新令牌有效期（秒），30 天，与 Node 版 REFRESH_TTL_SECONDS 一致 */
export const REFRESH_TTL_SECONDS = 30 * 24 * 3600;
/** PBKDF2 迭代次数：原生实现约 3~6ms，留足免费档 10ms CPU 预算给业务逻辑 */
export const PBKDF2_ITERATIONS = 12_000;
/** 口令哈希格式前缀：`pbkdf2-sha256$<iter>$<saltB64>$<hashB64>` */
const PBKDF2_PREFIX = 'pbkdf2-sha256';

const encoder = new TextEncoder(); // 全局复用，避免每次请求重复构造

/** 字符串转 UTF-8 字节 */
function utf8(value: string): Uint8Array {
  return encoder.encode(value); // TextEncoder 输出即 UTF-8
}

/** WebCrypto 的 BufferSource 与 TS 5.9 的 Uint8Array 泛型不完全兼容，统一在此处断言 */
function bs(value: Uint8Array): BufferSource {
  return value as unknown as BufferSource; // 运行时就是字节数组，类型层只需抹平 SharedArrayBuffer 分支
}

/** 字节转 base64url（无填充），JWT 与不透明令牌共用 */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''; // 逐字节拼字符串，分段避免大数组 apply 爆栈
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] as number);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); // 标准 base64 → base64url
}

/** base64url 转字节，非法输入抛 VALIDATION_FAILED */
export function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/'); // 还原成标准 base64 字符集
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4); // 补齐 4 的倍数，atob 要求定长
  try {
    const binary = atob(padded); // 解码
    const out = new Uint8Array(binary.length); // 目标字节数组
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i); // 逐字节写入
    return out;
  } catch {
    throw new AppError('VALIDATION_FAILED', '令牌编码不合法'); // 用户直传乱码时给 400 而不是 500
  }
}

/** 导入 HMAC-SHA256 密钥；secret 为空时直接报配置错误 */
async function hmacKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new AppError('AUTH_UNAUTHORIZED', '服务端未配置 JWT 密钥'); // 配置缺失不能静默签出可伪造令牌
  return crypto.subtle.importKey('raw', bs(utf8(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']); // 原生 HMAC 密钥
}

/** SHA-256 十六进制摘要：请求指纹与令牌哈希共用 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bs(utf8(input))); // 原生摘要
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''); // 转 16 进制小写
}

/** 常数时间字符串比较：先各自取定长摘要，再逐字节异或累计 */
export async function secureEqual(a: string, b: string): Promise<boolean> {
  const left = new Uint8Array(await crypto.subtle.digest('SHA-256', bs(utf8(a)))); // 等长摘要消除长度差
  const right = new Uint8Array(await crypto.subtle.digest('SHA-256', bs(utf8(b)))); // 同上
  let diff = 0; // 累计差异位
  for (let i = 0; i < left.length; i += 1) diff |= (left[i] as number) ^ (right[i] as number); // 全量遍历，不提前返回
  return diff === 0; // 全等才返回 true
}

/** 生成不透明随机令牌：32 字节熵，base64url 可直接放 Header / URL */
export function newOpaqueToken(): string {
  const bytes = new Uint8Array(32); // 256 位随机
  crypto.getRandomValues(bytes); // 平台 CSPRNG
  return toBase64Url(bytes); // 无需转义的编码
}

/** 签发访问令牌：载荷与 Node 版一致（sub / region / typ / iat / exp） */
export async function signAccessToken(userId: string, region: string, secret: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000); // JWT 用秒级时间戳
  const header = toBase64Url(utf8(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))); // 固定头，算法白名单由校验端强制
  const payload = toBase64Url(utf8(JSON.stringify({ sub: userId, region, typ: 'access', iat: now, exp: now + ACCESS_TTL_SECONDS }))); // 最小必要声明
  const signingInput = `${header}.${payload}`; // 签名输入为 header.payload
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), bs(utf8(signingInput))); // 原生 HMAC 签名
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`; // 拼成三段式 JWT
}

/** 校验访问令牌并取出用户 ID 与区域；任何异常统一转 401 */
export async function verifyAccessToken(token: string, secret: string): Promise<{ sub: string; region: string }> {
  const parts = token.split('.'); // JWT 必须三段
  if (parts.length !== 3) throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期');
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string]; // 解构三段
  const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), bs(fromBase64Url(sigB64)), bs(utf8(`${headerB64}.${payloadB64}`))); // 常数时间验签
  if (!valid) throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期'); // 签名不符
  let payload: Record<string, unknown>; // 解析后的载荷
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as Record<string, unknown>; // base64url JSON 解码
  } catch {
    throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期'); // 载荷不是合法 JSON
  }
  const header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerB64))) as { alg?: string }; // 头部只用来复核算法
  if (header.alg !== 'HS256') throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期'); // 拒绝 alg 降级
  const sub = payload.sub; // 用户主键
  if (typeof sub !== 'string' || sub.length === 0) throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期'); // sub 必填
  const exp = Number(payload.exp ?? 0); // 过期时间
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) throw new AppError('AUTH_UNAUTHORIZED', '访问令牌已失效或过期'); // 过期判定
  return { sub, region: String(payload.region ?? '') }; // 与 Node 版返回结构一致
}

/** 导入 PBKDF2 基础密钥材料 */
async function pbkdf2Key(password: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bs(utf8(password)), 'PBKDF2', false, ['deriveBits']); // 口令只作派生输入，不可导出
}

/** 派生口令哈希字节 */
async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: bs(salt), iterations, hash: 'SHA-256' } as Pbkdf2Params, await pbkdf2Key(password), 256); // 256 位输出
  return new Uint8Array(bits); // 统一成字节数组
}

/** 生成口令哈希：每次随机 16 字节盐，格式自带算法与迭代次数便于后续升级 */
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16); // 每账号独立盐
  crypto.getRandomValues(salt); // CSPRNG
  const derived = await derive(password, salt, PBKDF2_ITERATIONS); // 派生
  return `${PBKDF2_PREFIX}$${PBKDF2_ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(derived)}`; // 自描述格式
}

/** 判定库内哈希是否为 Node 版 bcrypt（`$2a$` / `$2b$` / `$2y$` 前缀） */
export function isBcryptHash(hash: string): boolean {
  return /^\$2[aby]\$/.test(hash); // 只认标准 bcrypt 前缀
}

/**
 * 校验口令。返回 scheme 让调用方决定是否触发「在线迁移」（登录成功后用新格式重写哈希）。
 * bcrypt 哈希在免费 Workers 上无法验算（CPU 超限），此处显式返回 unsupported，由登录路由给出可诊断的 409/500 说明，
 * 而不是假装校验失败——后者会让存量用户误以为口令错了。
 */
export async function verifyPassword(password: string, hash: string): Promise<{ ok: boolean; scheme: 'pbkdf2' | 'bcrypt' | 'unknown' }> {
  if (hash.startsWith(`${PBKDF2_PREFIX}$`)) { // 新格式
    const parts = hash.split('$'); // 四段：前缀 / 迭代 / 盐 / 摘要
    const iterations = Number(parts[1] ?? 0); // 迭代次数来自存储串，便于平滑升级
    if (!Number.isInteger(iterations) || iterations <= 0) return { ok: false, scheme: 'unknown' }; // 脏数据
    const salt = fromBase64Url(parts[2] ?? ''); // 盐
    const expected = parts[3] ?? ''; // 期望摘要
    const derived = await derive(password, salt, iterations); // 按同样参数派生
    return { ok: await secureEqual(toBase64Url(derived), expected), scheme: 'pbkdf2' }; // 常数时间比较
  }
  if (isBcryptHash(hash)) return { ok: false, scheme: 'bcrypt' }; // 免费档不支持，交给路由层提示迁移
  return { ok: false, scheme: 'unknown' }; // 未知格式一律拒绝
}

/** 判定是否需要重算哈希：迭代次数低于当前目标即视为弱哈希 */
export function needsRehash(hash: string): boolean {
  if (!hash.startsWith(`${PBKDF2_PREFIX}$`)) return true; // 非 PBKDF2 一律重算
  const iterations = Number(hash.split('$')[1] ?? 0); // 读取存储迭代次数
  return iterations < PBKDF2_ITERATIONS; // 低于目标即重算
}

/** 身份提供方：国内手机号 / 国际邮箱 / 既有账号用户名（与 Node 版一致） */
export type IdentityProvider = 'phone' | 'email' | 'username';

/** 归一化后的身份 */
export interface NormalizedIdentity {
  provider: IdentityProvider; // 身份类型
  identifier: string; // 归一标识：手机号去 +86、邮箱与用户名转小写
}

const PHONE_RE = /^1[3-9]\d{9}$/; // 大陆手机号
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // 邮箱最小校验
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/; // 用户名 3–32 位字母数字与 _-.

/** 按标识形态推断通道，仅在口令登录未显式传 provider 时使用 */
export function detectIdentityProvider(identifier: string): IdentityProvider {
  const value = identifier.trim(); // 去空白
  if (value.includes('@')) return 'email'; // @ 优先判邮箱
  if (value.startsWith('+') || /^\d/.test(value)) return 'phone'; // 带国家码或纯数字开头按手机号
  return 'username'; // 其余按用户名
}

/** 校验区域与通道匹配并归一化标识；与 Node 版规则逐条对齐 */
export function normalizeIdentity(region: 'cn' | 'global', provider: string, raw: string): NormalizedIdentity {
  const value = raw.trim(); // 去首尾空白
  if (provider === 'phone') { // 手机通道：先校验地区归属，再验号码格式
    if (region !== 'cn') throw new AppError('VALIDATION_FAILED', '手机身份仅在大陆地区可用', { field: 'identifier' });
    const phone = value.replace(/^\+?86/, ''); // 容忍 +86 / 86 前缀
    if (!PHONE_RE.test(phone)) throw new AppError('VALIDATION_FAILED', '大陆手机号格式不正确', { field: 'identifier' });
    return { provider: 'phone', identifier: phone };
  }
  if (provider === 'email') { // 邮箱通道：国际地区，地区与格式双重校验
    if (region !== 'global') throw new AppError('VALIDATION_FAILED', '邮箱身份仅在国际地区可用', { field: 'identifier' });
    const email = value.toLowerCase(); // 邮箱大小写不敏感
    if (!EMAIL_RE.test(email)) throw new AppError('VALIDATION_FAILED', '邮箱地址格式不正确', { field: 'identifier' });
    return { provider: 'email', identifier: email };
  }
  if (provider === 'username') { // 用户名通道：国际地区，地区与格式双重校验
    if (region !== 'global') throw new AppError('VALIDATION_FAILED', '用户名身份仅在国际地区可用', { field: 'identifier' });
    const username = value.toLowerCase(); // 用户名大小写不敏感
    if (!USERNAME_RE.test(username)) throw new AppError('VALIDATION_FAILED', '用户名格式不正确（3-32 位字母、数字、下划线、短横线或点）', { field: 'identifier' });
    return { provider: 'username', identifier: username };
  }
  throw new AppError('VALIDATION_FAILED', '不支持的登录方式', { field: 'provider' }); // 未知通道拒绝
}
