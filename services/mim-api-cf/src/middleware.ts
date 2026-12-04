/**
 * 边缘运行时中间件：请求追踪、CORS、门禁、可选/强制鉴权、RBAC、缓存头、统一错误信封。
 *
 * 门禁口径与 Node 版 `middleware.ts`（2026-11-16 定稿）逐条对齐：
 *   1. 安全方法（GET/HEAD/OPTIONS）默认匿名放行，只拦 AUTH_REQUIRED_READ_* 的个人与资金路径；
 *   2. 写方法默认拦截，只放行 ANONYMOUS_WRITE_EXCEPTIONS（渠道回调 / 签名媒体 / 推广上报）；
 *   3. 开关只有 MIM_FORCE_LOGIN，默认开启。
 * 之所以把这些清单复制过来而不是 import Node 文件：Node 版文件顶部 import 了 express 与 better-sqlite3，
 * 直接引用会把整个 Node 运行时拖进 Worker 包。
 */

import { AppError, isAppError } from '@mim/core-domain'; // 业务异常与类型守卫
import type { Context, MiddlewareHandler } from 'hono'; // Hono 中间件签名
import { sha256Hex } from './auth.js'; // 常量时间比较与摘要
import type { AppEnv, AuthUser, Bindings } from './types.js'; // 上下文类型

/** 安全方法：读语义默认匿名放行 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** 门禁精确公开路径 */
const PUBLIC_PATHS = new Set<string>([
  '/api/v1/healthz', // 监控探活别名
  '/api/v1/ready', // 就绪探针
  '/api/v1/site/config', // 登录页渲染所需的站点公开元数据
  '/api/v1/site/options', // 站点选项公开字段
  '/api/v1/security/status', // 登录页据此决定是否渲染验证码
]);

/** 门禁公开前缀：登录链路与后台 */
const PUBLIC_PREFIXES = ['/api/v1/auth/', '/api/v1/admin/'];

/** 写方法匿名例外：靠签名 / 预签名 / 指纹频控验真，无用户令牌可用 */
const ANONYMOUS_WRITE_EXCEPTIONS: Array<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/api\/v1\/payments\/[a-z0-9_]+\/notify$/ }, // 支付渠道异步通知
  { method: 'PUT', pattern: /^\/api\/v1\/media\/objects\/.+$/ }, // 签名媒体上传
  { method: 'DELETE', pattern: /^\/api\/v1\/media\/objects\/.+$/ }, // 签名媒体删除
  { method: 'POST', pattern: /^\/api\/v1\/promotions\/[a-z0-9_-]+\/click$/ }, // 推广点击上报
  { method: 'POST', pattern: /^\/api\/v1\/promotions\/[a-z0-9_-]+\/conversion$/ }, // 推广转化上报
];

/** 需要登录的读路径（个人数据与资金） */
const AUTH_REQUIRED_READ_PATHS = new Set<string>([
  '/api/v1/me',
  '/api/v1/me/oauth',
  '/api/v1/wallet',
  '/api/v1/wallet/withdrawals',
  '/api/v1/shop/orders',
  '/api/v1/after-sales',
  '/api/v1/referral',
  '/api/v1/reports/mine',
  '/api/v1/community/reports/mine',
  '/api/v1/assets/mine/list',
  '/api/v1/community/favorites',
  '/api/v1/community/notifications',
  '/api/v1/community/appeals/mine',
  '/api/v1/community/follows/boards',
  '/api/v1/commerce/orders',
  '/api/v1/commerce/orders/summary',
  '/api/v1/im/conversations',
  '/api/v1/im/users',
]);

/** 需要登录的读路径前缀（带路径参数的个人 / 资金接口） */
const AUTH_REQUIRED_READ_PREFIXES: RegExp[] = [
  /^\/api\/v1\/me\//,
  /^\/api\/v1\/wallet\//,
  /^\/api\/v1\/shop\/orders\//,
  /^\/api\/v1\/after-sales\//,
  /^\/api\/v1\/referral\//,
  /^\/api\/v1\/reports\//,
  /^\/api\/v1\/community\/favorites/,
  /^\/api\/v1\/community\/notifications/,
  /^\/api\/v1\/community\/boards\/[^/]+\/reports$/,
  /^\/api\/v1\/commerce\/orders\//,
  /^\/api\/v1\/payments\//,
  /^\/api\/v1\/im\//,
  /^\/api\/v1\/messaging\//,
];

/** 读取门禁开关：默认开启，只有显式 0/false/off 关闭 */
export function isForceLoginEnabled(env: Bindings): boolean {
  const raw = String(env.MIM_FORCE_LOGIN ?? '').trim().toLowerCase(); // 未配置视为开启
  return !(raw === '0' || raw === 'false' || raw === 'off'); // 三个否定值才关闭
}

/** 自助注册开关：只有 1 打开 */
export function isRegistrationEnabled(env: Bindings): boolean {
  return String(env.MIM_REGISTRATION_ENABLED ?? '').trim() === '1'; // 与 Node 版同一口径
}

/** 判定公开（登录链路 / 后台 / 匿名写例外） */
function isPublic(method: string, pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true; // 必要公开元数据
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return true; // 登录链路与后台
  const upper = method.toUpperCase(); // 例外按方法匹配
  return ANONYMOUS_WRITE_EXCEPTIONS.some((item) => item.method === upper && item.pattern.test(pathname)); // 渠道回调等
}

/** 判定是否需要登录读 */
function isAuthRequiredRead(pathname: string): boolean {
  if (AUTH_REQUIRED_READ_PATHS.has(pathname)) return true; // 精确
  return AUTH_REQUIRED_READ_PREFIXES.some((p) => p.test(pathname)); // 前缀
}

/** 判定是否匿名可读 */
function isAnonymousRead(method: string, pathname: string): boolean {
  if (!SAFE_METHODS.has(method.toUpperCase())) return false; // 写方法默认拦截
  return !isAuthRequiredRead(pathname); // 读默认放行，只拦个人与钱
}

/** 请求追踪：优先使用上游传入的 X-Request-Id，否则生成 UUID */
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const incoming = c.req.header('x-request-id') ?? ''; // 上游探针 / 反代可能已带
  const id = incoming.trim() || crypto.randomUUID(); // 无则生成
  c.set('requestId', id); // 写进上下文变量
  c.header('X-Request-Id', id, { append: false }); // 回显，便于前端报障
  await next(); // 继续链路
};

/** CORS：按 MIM_CORS_ORIGINS 白名单放行；未配置则完全不挂跨域头（保持同源行为） */
export const cors: MiddlewareHandler<AppEnv> = async (c, next) => {
  const config = String(c.env.MIM_CORS_ORIGINS ?? '').trim(); // 逗号分隔白名单
  if (!config) {
    await next(); // 未配置：不处理
    return;
  }
  const origins = config.split(',').map((o) => o.trim()).filter(Boolean); // 去空白与空项
  const origin = c.req.header('Origin') ?? ''; // 请求来源
  if (origin && origins.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin); // 精确回显来源
    c.header('Vary', 'Origin'); // 缓存按来源分键
    c.header('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS'); // 含 PUT 覆盖对象直传
    c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Request-Id, X-Admin-Token'); // 鉴权与幂等头
    c.header('Access-Control-Expose-Headers', 'X-Request-Id'); // 让浏览器读到追踪 ID
    c.header('Access-Control-Max-Age', '86400'); // 预检缓存一天
  }
  if (c.req.method === 'OPTIONS') return c.body(null, 204); // 预检直接 204
  await next(); // 其余继续
};

/** 从 users 表按 id 取用户行，供鉴权与 optionalAuth 共用 */
export async function loadAuthUser(c: Context<AppEnv>, userId: string): Promise<AuthUser | null> {
  const row = await c.env.MIM_DB.prepare(
    `SELECT id, member_no, region, status, display_name, locale, timezone, is_guest
       FROM users WHERE id = ?`,
  )
    .bind(userId)
    .first<AuthUser>(); // 只取鉴权需要的列
  return row ?? null; // 无行表示账号已不存在
}

/** 解析 Bearer 令牌；失败抛 AUTH_UNAUTHORIZED，账号注销冷静期同样拒绝 */
export async function resolveBearerUser(c: Context<AppEnv>): Promise<AuthUser> {
  const header = c.req.header('authorization') ?? ''; // 读取授权头
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''; // 只接受 Bearer 方案
  if (!token) throw new AppError('AUTH_UNAUTHORIZED', '缺少登录凭证'); // 无令牌
  const secret = String(c.env.MIM_JWT_SECRET ?? ''); // 密钥来自 Pages secret
  const { sub } = await import('./auth.js').then((m) => m.verifyAccessToken(token, secret)); // 动态导入避免顶层循环依赖
  const user = await loadAuthUser(c, sub); // 实时查库，保证删除 / 停用即时生效
  if (!user) throw new AppError('AUTH_UNAUTHORIZED', '账号不存在或已注销'); // 用户已删
  if (user.status === 'deleted') throw new AppError('AUTH_UNAUTHORIZED', '账号已注销'); // 已删除
  if (user.status === 'pending_deletion') throw new AppError('AUTH_UNAUTHORIZED', '账号处于注销冷静期，请先撤销注销'); // 冷静期
  return user; // 返回最小视图
}

/** 可选鉴权：有有效令牌就填充 user，无效按匿名继续（公开读不能因本地过期令牌变 401） */
export const optionalAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('authorization') ?? ''; // 有没有带令牌
  if (header) {
    try {
      c.set('user', await resolveBearerUser(c)); // 填当前用户
    } catch {
      /* 公开接口按匿名处理，个人化字段回落 false */
    }
  }
  await next(); // 继续
};

/** 强制鉴权：失败抛 401 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await resolveBearerUser(c); // 抛错即中断
  c.set('user', user); // 写上下文
  await next(); // 继续
};

/** 判定请求是否命中超管引导令牌；带错令牌抛 401，不静默降级 */
async function adminTokenMatches(c: Context<AppEnv>): Promise<boolean> {
  const expected = String(c.env.MIM_ADMIN_TOKEN ?? '').trim(); // 未配置即关闭引导通道
  if (!expected) return false;
  const provided = (c.req.header('x-admin-token') ?? '').trim(); // 客户端令牌
  if (!provided) return false;
  const equal = await import('./auth.js').then((m) => m.secureEqual(provided, expected)); // 常数时间比较
  if (!equal) throw new AppError('AUTH_UNAUTHORIZED', '管理员令牌无效'); // 带错令牌要显式失败
  return true; // 命中
}

/** 门禁中间件：匿名可读放行 / 登录链路公开 / 其余未认证 401 */
export const authGate: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isForceLoginEnabled(c.env)) {
    await next(); // 开关关闭：恢复按路由鉴权模型
    return;
  }
  const method = c.req.method; // 方法
  const pathname = new URL(c.req.url).pathname; // 去掉查询串
  if (isPublic(method, pathname)) {
    await next(); // 公开
    return;
  }
  if (isAnonymousRead(method, pathname)) {
    await optionalAuth(c, next); // 匿名可读，带令牌则解析
    return;
  }
  if (await adminTokenMatches(c)) {
    c.set('adminBootstrap', true); // 引导通道等同认证
    await next();
    return;
  }
  const user = await resolveBearerUser(c); // 无令牌 / 无效 → 401
  c.set('user', user); // 挂用户
  await next();
};

/** 读取用户经由角色继承到的全部权限码；权限不进 JWT，保证收回角色即时生效 */
export async function loadPermissions(c: Context<AppEnv>, userId: string): Promise<Set<string>> {
  const rows = await c.env.MIM_DB.prepare(
    `SELECT DISTINCT rp.permission_code AS code
       FROM user_roles ur
       JOIN role_permissions rp ON rp.role_code = ur.role_code
      WHERE ur.user_id = ?`,
  )
    .bind(userId)
    .all<{ code: string }>();
  return new Set((rows.results ?? []).map((r) => r.code)); // Set 便于 O(1) 判定
}

/** RBAC 门禁：引导令牌视同全权限，否则要求 JWT 且权限集合覆盖 */
export function requirePermission(permission: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (await adminTokenMatches(c)) {
      c.set('adminBootstrap', true); // 冷启动通道
      await next();
      return;
    }
    const user = await resolveBearerUser(c); // 401
    c.set('user', user);
    const granted = await loadPermissions(c, user.id); // 实时查库
    if (!granted.has(permission)) throw new AppError('FORBIDDEN', '无操作权限', { permission }); // 403
    await next();
  };
}

/** 公开读缓存头：弱 ETag + Cache-Control 60s + 304 命中；私有路径跳过 */
export const cacheHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next(); // 先让业务产出响应
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return; // 只对读方法
  if (c.res.status !== 200) return; // 只缓存成功响应
  const pathname = new URL(c.req.url).pathname; // 路径
  if (isAuthRequiredRead(pathname) || pathname.startsWith('/api/v1/im/')) return; // 个人与资金数据绝不进共享缓存
  const body = await c.res.clone().text(); // 读一份响应体算摘要，原响应保留
  const etag = `W/"${(await sha256Hex(body)).slice(0, 16)}"`; // 弱 ETag：内容指纹前 16 位
  const inm = c.req.header('if-none-match') ?? ''; // 条件请求
  if (inm && inm === etag) { // 客户端携带的 ETag 与当前内容指纹一致即命中缓存
    c.res = new Response(null, { status: 304, headers: { ETag: etag } }); // 命中直接 304，省带宽
    return;
  }
  c.header('ETag', etag); // 回写 ETag
  c.header('Cache-Control', 'public, max-age=60'); // 公开只读缓存 60 秒
};

/** 统一错误信封：业务异常按其 status，JSON 解析失败归一 400，其余 500 */
export function onError(err: unknown, c: Context<AppEnv>): Response {
  const requestIdValue = c.get('requestId') ?? ''; // 追踪 ID
  if (isAppError(err)) return c.json(err.toEnvelope(requestIdValue), err.status as never); // 业务异常原样输出
  if (err instanceof SyntaxError) {
    return c.json({ code: 'VALIDATION_FAILED', message: '请求体不是合法 JSON', request_id: requestIdValue }, 400); // body-parser 等价
  }
  console.error(`[${requestIdValue}] unhandled error`, err); // 未知异常留痕
  return c.json({ code: 'INTERNAL_ERROR', message: '服务内部错误', request_id: requestIdValue }, 500); // 不泄漏堆栈
}

/** 兜底 404，形状与 Node 版一致 */
export function notFound(c: Context<AppEnv>): Response {
  const requestIdValue = c.get('requestId') ?? ''; // 追踪 ID
  return c.json({ code: 'NOT_FOUND', message: `路由不存在：${c.req.method} ${new URL(c.req.url).pathname}`, request_id: requestIdValue }, 404);
}
