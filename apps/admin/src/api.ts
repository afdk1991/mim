/** 后台管理端 HTTP 客户端：统一处理基址、凭证注入与扁平错误信封解析 */

// 后端源站：留空表示同源（生产由 nginx 反代 /api，开发由 vite proxy 转发）
const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN ?? '').replace(/\/+$/, '');
// API 版本前缀：全部端点都挂在 /api/v1 下
const BASE = `${API_ORIGIN}/api/v1`;
// 凭证持久化键：带版本号，结构变更时可直接作废旧数据而不做迁移
const CREDENTIAL_KEY = 'mim.admin.credential.v1';

/** 两种后台身份凭证：引导令牌（x-admin-token）或登录后的 Bearer 令牌 */
export type Credential =
  // 超管引导通道：命中 MIM_ADMIN_TOKEN 即视为全权限，用于首个超管冷启动
  | { kind: 'token'; value: string }
  // 普通账号通道：登录接口签发的 JWT，权限由 RBAC 实时计算
  | { kind: 'bearer'; value: string };

/** 从 localStorage 读取凭证；解析失败一律按未登录处理，避免脏数据导致白屏 */
export function loadCredential(): Credential | null {
  // localStorage 在隐私模式或跨域 iframe 下可能抛错，统一兜底
  try {
    // 取出原始字符串
    const raw = window.localStorage.getItem(CREDENTIAL_KEY);
    // 无值即未登录
    if (!raw) return null;
    // 解析为结构化对象
    const parsed = JSON.parse(raw) as Partial<Credential>;
    // 校验 kind 与 value 同时合法才认为有效
    if ((parsed.kind === 'token' || parsed.kind === 'bearer') && typeof parsed.value === 'string' && parsed.value.length > 0) {
      // 类型收窄后返回
      return { kind: parsed.kind, value: parsed.value };
    } // 代码块结束
    // 结构不合法按未登录处理
    return null;
  } catch { // 代码块结束
    // 任何异常都视为无凭证
    return null;
  } // 代码块结束
} // 代码块结束

/** 写入或清除凭证；传 null 表示退出登录 */
export function saveCredential(credential: Credential | null): void {
  // 同样兜底存储异常
  try {
    // 清除场景
    if (!credential) {
      // 移除键值
      window.localStorage.removeItem(CREDENTIAL_KEY);
      // 结束
      return;
    } // 代码块结束
    // 写入序列化结果
    window.localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(credential));
  } catch { // 代码块结束
    // 存储失败不阻断主流程：本次会话仍持有内存中的凭证
  }
} // 代码块结束

/** 后端统一错误信封（扁平结构）：statusCode 由 HTTP 状态码提供，其余字段来自响应体 */
export class ApiError extends Error {
  // 业务错误码，如 AUTH_UNAUTHORIZED / FORBIDDEN / NOT_FOUND
  readonly code: string;
  // HTTP 状态码，便于视图区分未授权与其他失败
  readonly status: number;
  // 服务端请求 ID，用户报障时可直接定位日志
  readonly requestId: string;
  // 附加上下文，如 module_code / permission / unknown
  readonly details: unknown;

  /** 构造错误对象：message 直接使用服务端文案，避免前端二次翻译 */
  constructor(status: number, code: string, message: string, requestId: string, details: unknown) {
    // 传给 Error 的 message
    super(message);
    // 类名便于 devtools 识别
    this.name = 'ApiError';
    // 逐字段赋值
    this.code = code;
    // HTTP 状态码
    this.status = status;
    // 请求 ID
    this.requestId = requestId;
    // 附加详情
    this.details = details;
  } // 代码块结束
} // 代码块结束

// ── 401 全局拦截：视图外的被动退出由外壳统一订阅，避免每个视图各自处理 401 ──

/** 凭证失效回调：收到 401 的 ApiError，由外壳决定是否踢回登录页 */
type UnauthorizedHandler = (error: ApiError) => void;
// 订阅者清单：模块级单例，外壳在挂载时注册、卸载时退订
const unauthorizedHandlers: UnauthorizedHandler[] = [];

/**
 * 订阅凭证失效（HTTP 401）事件；返回退订函数。
 * 仅在已登录外壳内注册：登录页自身的匿名请求 401 不触发退出。
 */
export function onUnauthorized(handler: UnauthorizedHandler): () => void {
  unauthorizedHandlers.push(handler); // 登记回调
  return () => {
    const index = unauthorizedHandlers.indexOf(handler); // 定位回调
    if (index >= 0) unauthorizedHandlers.splice(index, 1); // 退订
  };
} // onUnauthorized 结束

/** 通知全部订阅者；401 仍照常抛出，视图内错误通道不被吞掉 */
function notifyUnauthorized(error: ApiError): void {
  for (const handler of unauthorizedHandlers) handler(error); // 逐个回调
} // notifyUnauthorized 结束

/** 单次请求的可选参数 */
interface RequestOptions {
  // HTTP 方法，默认 GET
  method?: string;
  // 请求体：存在时序列化为 JSON 并自动补 Content-Type
  body?: unknown;
  // 本次请求所用凭证；显式传 null 表示匿名请求
  credential?: Credential | null;
  // 附加自定义请求头（如管理端区域通道 x-region），在凭证注入后合并以避免覆盖认证头
  headers?: Record<string, string>;
} // 代码块结束

/** 把任意异常转成可读文案：ApiError 取 message，其余兜底字符串化 */
export function describeError(error: unknown): string {
  // 业务错误直接展示服务端文案
  if (error instanceof ApiError) return `${error.code}: ${error.message}`;
  // 原生 Error 取其 message
  if (error instanceof Error) return error.message;
  // 其他情况兜底
  return String(error);
} // 代码块结束

/** 核心请求函数：负责拼 URL、注入凭证、解析错误信封与空响应 */
async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  // 组装请求头；Accept 固定声明期望 JSON
  const headers: Record<string, string> = { Accept: 'application/json' };
  // 有请求体时声明 Content-Type
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  // 注入凭证：token 走自定义头，bearer 走标准 Authorization
  if (options.credential?.kind === 'token') {
    // 引导令牌头名与后端 CORS allowedHeaders 保持一致
    headers['X-Admin-Token'] = options.credential.value;
  } else if (options.credential?.kind === 'bearer') { // 代码块结束
    // 标准 Bearer 方案
    headers.Authorization = `Bearer ${options.credential.value}`;
  } // 代码块结束
  // 合并调用方自定义头：放在凭证注入之后，但不允许覆盖认证头，防止误把身份写丢
  if (options.headers) {
    // 逐个键合并
    for (const [key, value] of Object.entries(options.headers)) {
      // 跳过认证相关头，避免自定义头把凭证顶掉
      if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'x-admin-token') continue;
      // 写入其余自定义头
      headers[key] = value;
    } // 代码块结束
  } // 代码块结束
  // 写操作补幂等键：后端在 REQUIRE_IDEMPOTENCY 打开时会强制要求，缺失会 400
  if ((options.method ?? 'GET') !== 'GET' && !headers['idempotency-key'] && !headers['Idempotency-Key']) {
    // crypto.randomUUID 仅在安全上下文可用（HTTPS / localhost），局域网 http 下退化为时间戳+随机数
    headers['idempotency-key'] =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' // 执行当前业务步骤
        ? crypto.randomUUID() // 现代浏览器安全上下文
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; // 兜底方案，仍保证低碰撞
  } // 代码块结束
  // 发起请求
  const response = await fetch(`${BASE}${path}`, {
    // 默认 GET
    method: options.method ?? 'GET',
    // 后台必须绕过 HTTP 缓存：公开读接口带 Cache-Control: max-age=60，删除 / 编辑后刷新列表会读到旧数据
    cache: 'no-store',
    // 请求头
    headers,
    // 只有带 body 时才序列化，避免 GET 请求出现空字符串体
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }); // 代码块结束
  // 读取文本：204 或非 JSON 响应下也能安全处理
  const text = await response.text();
  // 尝试解析 JSON，失败则保留 null
  let payload: unknown = null;
  // 仅在有内容时解析
  if (text.length > 0) {
    // 解析异常说明不是 JSON，按空处理让下面的错误分支兜底
    try {
      payload = JSON.parse(text) as unknown; // 赋值：更新变量 payload 的取值
    } catch { // 代码块结束
      // 非 JSON 响应体忽略
      payload = null;
    } // 代码块结束
  } // 代码块结束
  // 非 2xx 一律构造 ApiError
  if (!response.ok) {
    // 取出扁平信封字段，缺失时给出可读兜底
    const body = (payload ?? {}) as { code?: string; message?: string; request_id?: string; details?: unknown };
    // 构造结构化错误，视图按 code/status 分支处理
    const error = new ApiError(
      // HTTP 状态码
      response.status,
      // 业务错误码兜底为 HTTP_ERROR
      body.code ?? 'HTTP_ERROR',
      // 错误文案兜底为状态行
      body.message ?? `request failed with status ${response.status}`,
      // 请求 ID 缺失时给空串
      body.request_id ?? '',
      // 附加详情原样透出
      body.details,
    );
    // 401 视为凭证失效：先通知外壳统一踢回登录页，再照常抛出供视图错误通道处理
    if (response.status === 401) notifyUnauthorized(error);
    throw error; // 执行当前业务步骤
  } // 代码块结束
  // 空响应体（如 204）按 undefined 处理
  return (payload ?? undefined) as T;
} // 代码块结束

/** 下载类接口：直接读取 Blob（不解析 JSON），供审计流水导出等附件下载使用；错误信封与 request 同一口径 */
async function requestBlob(path: string, credential: Credential | null = null): Promise<Blob> {
  // 组装请求头：鉴权口径与普通 request 一致，token 走自定义头，bearer 走标准 Authorization
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (credential?.kind === 'token') { // 条件判断：成立时进入该分支
    headers['X-Admin-Token'] = credential.value;
  } else if (credential?.kind === 'bearer') { // 条件不成立的备选分支
    headers.Authorization = `Bearer ${credential.value}`;
  }
  // 只读 GET，天然幂等，无需补幂等键；绕过 HTTP 缓存避免拿到旧导出
  const response = await fetch(`${BASE}${path}`, { method: 'GET', cache: 'no-store', headers });
  // 非 2xx 先读文本尝试解析扁平错误信封，避免页面拿到乱码错误体
  if (!response.ok) {
    const text = await response.text();
    let envelope: { code?: string; message?: string; request_id?: string; details?: unknown } = {};
    if (text.length > 0) { // 条件判断：成立时进入该分支
      try { // 进入尝试块，异常在下方统一捕获
        envelope = JSON.parse(text) as typeof envelope;
      } catch { // 捕获异常并转成本地化提示
        envelope = {}; // 非 JSON 错误响应按空信封兜底
      }
    }
    const error = new ApiError(
      response.status,
      envelope.code ?? 'HTTP_ERROR',
      envelope.message ?? response.statusText,
      envelope.request_id ?? '',
      envelope.details,
    );
    // 401 同样走全局凭证失效通知，与普通请求一致
    if (response.status === 401) notifyUnauthorized(error);
    throw error;
  }
  // 直接返回二进制 Blob；文件名由调用方按导出类型与日期生成
  return response.blob();
} // requestBlob 结束

// ── 认证 ──────────────────────────────────────────────────────────────────

/** 登录后返回的用户主体：与后端 userPayload 字段严格对齐 */
export interface AuthUser {
  // 用户主键
  id: string;
  // 所属区域 cn / global
  region: string;
  // 账号状态
  status: string;
  // 展示名
  display_name: string;
  // 语言偏好
  locale: string;
  // 时区
  timezone: string;
  // 注销计划时间，null 表示未申请注销
  deletion_scheduled_at: string | null;
} // 代码块结束

/** 登录响应：令牌三元组 + 用户主体 */
interface LoginResponse {
  // 令牌类型，固定 Bearer
  token_type: string;
  // 访问令牌
  access_token: string;
  // 刷新令牌（本后台暂不做静默续期）
  refresh_token: string;
  // 过期秒数
  expires_in: number;
  // 用户主体
  user: AuthUser;
} // 代码块结束

/** 登录图形验证码：生产环境强制 login 场景，缺票据会被后端 400 拒绝 */
export interface LoginCaptcha {
  // 本场景是否强制验证码
  required: boolean;
  // 验证码模式：off / image / slider / tencent / geetest4
  mode: string;
  // 题目 ID（image / slider 模式存在）
  id?: string;
  // 图形验证码 SVG（image 模式存在）
  svg?: string;
  // 过期时间（ISO 字符串）
  expires_at?: string;
}

/** 取登录场景验证码题目：匿名接口，不受全站强制登录门禁影响 */
export function fetchLoginCaptcha(): Promise<LoginCaptcha> {
  // 场景参数固定 login，与后端 createCaptchaMiddleware('login') 对齐
  return request<LoginCaptcha>('/auth/captcha?scene=login', { credential: null });
}

/** 账号密码登录所需的验证码票据 */
export interface LoginCaptchaTicket {
  // 题目 ID
  id: string;
  // 用户填写的答案
  code: string;
}

/** 账号密码登录：成功返回访问令牌与用户信息 */
export function loginWithPassword(
  identifier: string,
  password: string,
  captcha?: LoginCaptchaTicket,
): Promise<LoginResponse> {
  // 通道推断：含 @ 为邮箱（global）；匹配大陆手机号为 phone（cn）；其余字母开头账号串为 username（global），与后端 detectIdentityProvider 同口径
  const trimmed = identifier.trim(); // 去首尾空白后再判形态，避免误判
  const isEmail = trimmed.includes('@'); // @ 是邮箱强特征
  const isPhone = /^\+?(86)?1[3-9]\d{9}$/.test(trimmed); // 容忍 +86 / 86 前缀的大陆手机号
  const region = isPhone ? 'cn' : 'global'; // 手机号只在 cn，邮箱与用户名只在 global
  const provider = isEmail ? 'email' : isPhone ? 'phone' : 'username'; // 三通道分流
  // 调用密码登录端点，device 标记来源便于后端审计
  return request<LoginResponse>('/auth/password', {
    // POST 提交凭证
    method: 'POST',
    // 请求体字段与 auth.ts 的 passwordBody 一致；验证码字段名与后端 verifyCaptcha 约定一致
    body: {
      region,
      provider,
      identifier,
      password,
      ...(captcha ? { captcha_id: captcha.id, captcha_code: captcha.code } : {}),
      device: { platform: 'admin', name: 'Mim 管理后台' },
    },
    // 登录本身是匿名请求
    credential: null,
  }); // 代码块结束
} // 代码块结束

// ── 身份与权限 ────────────────────────────────────────────────────────────

/** /admin/me 响应：当前身份、角色与实时权限 */
export interface AdminIdentity {
  // 是否来自 x-admin-token 引导通道
  bootstrap: boolean;
  // 真实用户主体；引导通道为 null
  user: AuthUser | null;
  // 生效角色码
  roles: string[];
  // 生效权限码（已排序）
  permissions: string[];
} // 代码块结束

/** 查询当前身份：登录校验与首屏权限门禁都依赖它 */
export function getAdminMe(credential: Credential): Promise<AdminIdentity> {
  // 读取身份端点
  return request<AdminIdentity>('/admin/me', { credential });
} // 代码块结束

// ── 概览统计面板 ────────────────────────────────────────────────────────────

/** 概览用户分组计数 */
export interface OverviewUsers {
  // 在职（active）用户数
  active: number;
  // 待注销（pending_deletion）用户数
  pending_deletion: number;
} // OverviewUsers 结束

/** 概览订单分组计数 */
export interface OverviewOrders {
  // 订单总数
  total: number;
  // 已支付口径（paid / delivered）
  paid: number;
  // 已签收（delivered）
  delivered: number;
} // OverviewOrders 结束

/** 概览待办分组计数：各队列口径与对应后台列表一致 */
export interface OverviewTodos {
  // 待审板块
  boards: number;
  // 待发货实物单
  to_ship: number;
  // 待处理售后
  after_sales: number;
  // 处理中提现
  withdrawals: number;
  // 待实名审核
  realname: number;
  // 待处理举报
  reports: number;
  // 待处理申诉
  appeals: number;
  // 待注销账号
  pending_deletion: number;
} // OverviewTodos 结束

/** 概览响应：金额单位一律分；GMV 为暂定口径（B-25 待确认），前端不新增财务承诺文案 */
export interface OverviewStats {
  // 用户分组
  users: OverviewUsers;
  // 订单分组
  orders: OverviewOrders;
  // 成交额（分，paid/delivered 桶，暂定口径）
  gmv_cents: number;
  // 待办分组
  todos: OverviewTodos;
} // OverviewStats 结束

/** 拉取概览统计面板：GET /admin/overview（rbac:read），无查询参数 */
export function fetchOverview(credential: Credential): Promise<OverviewStats> {
  return request<OverviewStats>('/admin/overview', { credential });
} // fetchOverview 结束

/** 权限点视图 */
export interface PermissionView {
  // 权限码，如 module:write
  code: string;
  // 多语言名称
  name: Record<string, string>;
  // 多语言描述
  description: Record<string, string>;
  // 是否内置权限点（内置不可删除）
  builtin: boolean;
  // 创建时间
  created_at: string;
  // 更新时间
  updated_at: string;
} // 代码块结束

/** 角色视图 */
export interface RoleView {
  // 角色码
  code: string;
  // 多语言名称
  name: Record<string, string>;
  // 多语言描述
  description: Record<string, string>;
  // 是否内置角色（内置不可改删）
  builtin: boolean;
  // 该角色当前权限码集合
  permissions: string[];
  // 创建时间
  created_at: string;
  // 更新时间
  updated_at: string;
} // 代码块结束

/** 列出全部权限点 */
export async function listPermissions(credential: Credential): Promise<PermissionView[]> {
  // 响应包了一层 permissions 字段
  const data = await request<{ permissions: PermissionView[] }>('/admin/permissions', { credential });
  // 直接取数组，视图无需再解构
  return data.permissions;
} // 代码块结束

/** 列出全部角色 */
export async function listRoles(credential: Credential): Promise<RoleView[]> {
  // 响应包了一层 roles 字段
  const data = await request<{ roles: RoleView[] }>('/admin/roles', { credential });
  // 返回数组
  return data.roles;
} // 代码块结束

/** 新建角色的入参 */
export interface RoleCreatePayload {
  // 角色码，3-32 位小写字母开头
  code: string;
  // 多语言名称
  name: Record<string, string>;
  // 多语言描述，选填
  description?: Record<string, string>;
  // 初始权限码
  permissions?: string[];
} // 代码块结束

/** 新建角色：成功返回完整角色视图 */
export async function createRole(credential: Credential, payload: RoleCreatePayload): Promise<RoleView> {
  // 管理员角色创建接口（POST /admin/roles）
  const data = await request<{ role: RoleView }>('/admin/roles', { method: 'POST', body: payload, credential });
  // 解包角色对象
  return data.role;
} // 代码块结束

/** 修改角色名称/描述（内置角色后端会拒绝） */
export async function updateRole(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  code: string, // 对象字段 code：记录一项配置或数据
  payload: { name?: Record<string, string>; description?: Record<string, string> }, // 对象字段 payload：记录一项配置或数据
): Promise<RoleView> { // 执行当前业务步骤
  // 角色码需编码，防止特殊字符破坏路径
  const data = await request<{ role: RoleView }>(`/admin/roles/${encodeURIComponent(code)}`, {
    // PATCH 局部更新
    method: 'PATCH',
    // 请求体只带需要修改的字段
    body: payload,
    // 携带凭证
    credential,
  }); // 代码块结束
  // 解包角色
  return data.role;
} // 代码块结束

/** 删除角色：被用户引用时后端返回 409 */
export function deleteRole(credential: Credential, code: string): Promise<{ code: string; deleted: boolean }> {
  // DELETE 无请求体
  return request<{ code: string; deleted: boolean }>(`/admin/roles/${encodeURIComponent(code)}`, {
    // 删除方法
    method: 'DELETE',
    // 携带凭证
    credential,
  }); // 代码块结束
} // 代码块结束

/** 整体替换角色权限：传空数组即清空 */
export async function replaceRolePermissions(credential: Credential, code: string, permissions: string[]): Promise<string[]> {
  // PUT 语义为整体覆盖
  const data = await request<{ role_code: string; permissions: string[] }>(`/admin/roles/${encodeURIComponent(code)}/permissions`, {
    // 覆盖方法
    method: 'PUT',
    // 权限码数组
    body: { permissions },
    // 携带凭证
    credential,
  }); // 代码块结束
  // 返回后端落库后的最终权限集合
  return data.permissions;
} // 代码块结束

// ── 用户与用户角色 ────────────────────────────────────────────────────────

/** 用户列表行：含已授予角色码 */
export interface UserListRow {
  // 用户主键
  id: string;
  // 所属区域
  region: string;
  // 账号状态
  status: string;
  // 展示名
  display_name: string;
  // 语言偏好
  locale: string;
  // 时区
  timezone: string;
  // 注册时间
  created_at: string;
  // 更新时间
  updated_at: string;
  // 已授予角色码
  roles: string[];
} // 代码块结束

/** 用户列表分页结果 */
export interface UserListPage {
  // 当前页用户
  users: UserListRow[];
  // 匹配总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // 代码块结束

/** 分页查询用户：q 同时匹配 ID / 展示名 / 登录标识；role 为角色码精确筛选，与 q AND 叠加 */
export function listUsers(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  query: { q?: string; role?: string; limit?: number; offset?: number } = {}, // 对象字段 query：记录一项配置或数据
): Promise<UserListPage> { // 执行当前业务步骤
  // 组装查询串，空值不写入避免后端把空串当条件
  const params = new URLSearchParams();
  // 关键字
  if (query.q) params.set('q', query.q);
  // 角色码精确筛选
  if (query.role) params.set('role', query.role);
  // 每页条数
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  // 偏移量
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  // 拼接查询串：无参数时不带问号
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  // 发起请求
  return request<UserListPage>(`/admin/users${suffix}`, { credential });
} // 代码块结束

/** 用户角色授权行 */
export interface UserRoleRow {
  // 用户 ID
  user_id: string;
  // 角色码
  role_code: string;
  // 授权人
  granted_by: string;
  // 授权时间
  created_at: string;
} // 代码块结束

/** 查询某用户的角色授权列表 */
export async function listUserRoles(credential: Credential, userId: string): Promise<UserRoleRow[]> {
  // 路径参数编码，避免 ID 中的特殊字符破坏路由
  const data = await request<{ user_id: string; roles: UserRoleRow[] }>(
    // 目标路径
    `/admin/users/${encodeURIComponent(userId)}/roles`,
    // 携带凭证
    { credential },
  ); // 执行当前业务步骤
  // 返回授权数组
  return data.roles;
} // 代码块结束

/** 授予用户角色：首次 201、重复 200，两者都视为成功 */
export function grantUserRole(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  userId: string, // 对象字段 userId：记录一项配置或数据
  roleCode: string, // 对象字段 roleCode：记录一项配置或数据
): Promise<{ user_id: string; role_code: string; granted_by: string; created: boolean }> { // 执行当前业务步骤
  // POST 到用户角色集合
  return request(`/admin/users/${encodeURIComponent(userId)}/roles`, {
    // 新增语义
    method: 'POST',
    // 角色码请求体
    body: { role_code: roleCode },
    // 携带凭证
    credential,
  }); // 代码块结束
} // 代码块结束

/** 撤销用户角色 */
export function revokeUserRole(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  userId: string, // 对象字段 userId：记录一项配置或数据
  roleCode: string, // 对象字段 roleCode：记录一项配置或数据
): Promise<{ user_id: string; role_code: string; deleted: boolean }> { // 执行当前业务步骤
  // DELETE 精确到单个角色
  return request(`/admin/users/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleCode)}`, {
    // 删除方法
    method: 'DELETE',
    // 携带凭证
    credential,
  }); // 代码块结束
} // 代码块结束

/** 后台手工建号入参：口令强度由后端统一校验（8-128 位且含字母与数字） */
export interface AdminUserCreatePayload {
  // 账号所属区域，决定缺省身份类型
  region: 'cn' | 'global';
  // 身份类型，缺省按区域推断（cn→phone，global→email）
  provider?: 'phone' | 'email';
  // 手机号或邮箱
  identifier: string;
  // 初始口令
  password: string;
  // 展示名，选填
  display_name?: string;
  // 初始角色码，可空
  role_codes?: string[];
} // AdminUserCreatePayload 结束

/** 建号响应：最小用户视图 + 实际分配的角色 */
export interface AdminUserCreated {
  // 新账号关键字段；member_no 为自动分配的 Mim ID，历史库可能为 null
  user: { id: string; member_no: string | null; region: string; display_name: string; status: string };
  // 已分配角色码
  roles: string[];
} // AdminUserCreated 结束

/** 后台手工建号：注册关闭后的唯一建号入口，需 rbac:write */
export function createAdminUser(credential: Credential, payload: AdminUserCreatePayload): Promise<AdminUserCreated> {
  // POST /admin/users，成功返回 201
  return request<AdminUserCreated>('/admin/users', { method: 'POST', body: payload, credential });
} // createAdminUser 结束

/** 重置指定账号口令：后端同时吊销该账号全部会话，需 rbac:write */
export function resetAdminUserPassword(
  credential: Credential, // 对象字段 credential：当前后台凭证
  userId: string, // 对象字段 userId：目标账号
  password: string, // 对象字段 password：新口令明文
): Promise<{ user_id: string; password_updated: boolean; sessions_revoked: number }> {
  // POST /admin/users/:userId/password，路径参数需编码
  return request(`/admin/users/${encodeURIComponent(userId)}/password`, {
    // 写操作
    method: 'POST',
    // 请求体与后端 schema 一致
    body: { password },
    // 携带凭证
    credential,
  }); // 代码块结束
} // resetAdminUserPassword 结束

// ── 成长私信（系统身份私信） ──────────────────────────────────────────────

/** 受众筛选条件：与后端 GrowthDmAudience 对齐 */
export interface GrowthDmAudienceInput {
  user_ids?: string[]; // 指定用户
  region?: 'cn' | 'global'; // 注册地区
  created_after?: string; // 注册时间下界
  created_before?: string; // 注册时间上界
  query?: string; // 昵称 / Mim ID 关键词
  limit?: number; // 单批上限
} // 受众条件结束

/** 受众预览回执 */
export interface GrowthDmPreview {
  count: number; // 命中人数
  sample: Array<{ id: string; display_name: string; member_no: string | null; region: string }>; // 样本
} // 预览回执结束

/** 群发批次行 */
export interface GrowthDmCampaignRow {
  id: string; // 批次 ID
  dedupe_key: string; // 幂等键
  title: string; // 批次标题
  body: string; // 正文
  link_url: string | null; // 跳转地址
  link_label: string | null; // 按钮文案
  status: 'sending' | 'sent' | 'failed'; // 批次状态
  target_count: number; // 命中人数
  sent_count: number; // 成功人数
  skipped_count: number; // 跳过人数
  operator_id: string | null; // 发起人
  created_at: string; // 创建时间
  sent_at: string | null; // 完成时间
} // 批次行结束

/** 发送回执 */
export interface GrowthDmSendResult {
  duplicate: boolean; // 幂等命中
  campaign: GrowthDmCampaignRow; // 批次台账
  sent_count: number; // 本次实发人数
} // 发送回执结束

/** 预览受众：只读，不落库 */
export function previewGrowthDm(credential: Credential, audience: GrowthDmAudienceInput): Promise<GrowthDmPreview> {
  return request<GrowthDmPreview>('/admin/growth-dm/preview', {
    method: 'POST', // 只读预览也走 POST，避免条件过长超出 URL
    body: { audience }, // 受众条件
    credential, // 携带凭证
  });
} // previewGrowthDm 结束

/** 发送系统私信：dedupe_key 相同即幂等，重复提交不会二次发信 */
export function sendGrowthDm(
  credential: Credential,
  payload: {
    dedupe_key: string; // 幂等键
    title: string; // 批次标题
    body: string; // 正文
    link_url?: string; // 跳转地址
    link_label?: string; // 按钮文案
    audience: GrowthDmAudienceInput; // 受众条件
  },
): Promise<GrowthDmSendResult> {
  return request<GrowthDmSendResult>('/admin/growth-dm/send', {
    method: 'POST', // 写操作
    body: payload, // 请求体
    credential, // 携带凭证
  });
} // sendGrowthDm 结束

/** 群发批次分页结果 */
export interface GrowthDmCampaignPage {
  // 当前页批次
  campaigns: GrowthDmCampaignRow[];
  // 匹配总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // GrowthDmCampaignPage 结束

/** 批次受众明细行：只读，不回私信正文 */
export interface GrowthDmDeliveryRow {
  // 归属用户
  user_id: string;
  // 会话 ID
  conversation_id: string | null;
  // 消息 ID
  message_id: string | null;
  // 投递时间
  created_at: string;
  // 用户昵称，可能为 null
  user_name: string | null;
} // GrowthDmDeliveryRow 结束

/** 批次受众明细分页结果 */
export interface GrowthDmDeliveryPage {
  // 当前页明细
  items: GrowthDmDeliveryRow[];
  // 同批次明细总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // GrowthDmDeliveryPage 结束

/** 群发批次台账：status 可选过滤，limit/offset 分页，回读真实 total */
export async function listGrowthDmCampaigns(
  credential: Credential,
  query: { status?: 'sending' | 'sent' | 'failed'; limit?: number; offset?: number } = {},
): Promise<GrowthDmCampaignPage> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status); // 条件判断：成立时进入该分支
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  return request<GrowthDmCampaignPage>(`/admin/growth-dm/campaigns${suffix}`, { credential });
} // listGrowthDmCampaigns 结束

/** 批次受众明细：按 campaign_id 分页只读；批次不存在后端 404 */
export async function listCampaignDeliveries(
  credential: Credential,
  campaignId: string,
  query: { limit?: number; offset?: number } = {},
): Promise<GrowthDmDeliveryPage> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  return request<GrowthDmDeliveryPage>(
    `/admin/growth-dm/campaigns/${encodeURIComponent(campaignId)}/deliveries${suffix}`,
    { credential },
  );
} // listCampaignDeliveries 结束

// ── 审计流水 ──────────────────────────────────────────────────────────────

/** 审计流水行：对应 GET /admin/audit-logs 的 items；detail 已在服务端脱敏 */
export interface AuditLogEntry {
  // 审计主键
  id: string;
  // 操作人；引导令牌为 admin-bootstrap，系统动作为 null
  actor_id: string | null;
  // 操作人所属区域
  region: string | null;
  // 动作码，如 withdrawal.approve
  action: string;
  // 对象类型，如 user / product / plan / withdrawal
  target_type: string;
  // 对象主键或业务编码
  target_id: string | null;
  // 成功或失败
  result: 'success' | 'failure';
  // 已脱敏的操作明细
  detail: Record<string, unknown>;
  // 来源 IP，独立成列避免混入明细
  ip: string | null;
  // 服务端请求链路 ID
  request_id: string | null;
  // 发生时间（ISO-8601）
  created_at: string;
} // AuditLogEntry 结束

/** 审计流水分页结果 */
export interface AuditLogPage {
  // 当前页流水
  items: AuditLogEntry[];
  // 匹配总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // AuditLogPage 结束

/** 审计查询条件：全部可选，空值不写入查询串 */
export interface AuditLogQuery {
  // 动作码精确匹配
  action?: string;
  // 对象类型（可单独使用，按前缀匹配）
  target_type?: string;
  // 对象主键（与类型同时给出时精确匹配）
  target_id?: string;
  // 操作人精确匹配
  actor_id?: string;
  // 结果筛选
  result?: 'success' | 'failure';
  // 时间下界（ISO-8601，闭区间）
  from?: string;
  // 时间上界（ISO-8601，闭区间）
  to?: string;
  // 每页条数
  limit?: number;
  // 偏移量
  offset?: number;
} // AuditLogQuery 结束

/** 查询审计流水：倒序返回，支持动作 / 对象 / 操作人 / 结果组合筛选 */
export function listAuditLogs(credential: Credential, query: AuditLogQuery = {}): Promise<AuditLogPage> {
  // 组装查询串
  const params = new URLSearchParams();
  // 逐项写入，避免把空串当筛选条件
  if (query.action) params.set('action', query.action);
  // 对象类型
  if (query.target_type) params.set('target_type', query.target_type);
  // 对象主键
  if (query.target_id) params.set('target_id', query.target_id);
  // 操作人
  if (query.actor_id) params.set('actor_id', query.actor_id);
  // 结果
  if (query.result) params.set('result', query.result);
  // 时间下界（ISO-8601）
  if (query.from) params.set('from', query.from);
  // 时间上界（ISO-8601）
  if (query.to) params.set('to', query.to);
  // 分页
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  // 偏移量
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  // 无参数时不带问号
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  // 发起请求
  return request<AuditLogPage>(`/admin/audit-logs${suffix}`, { credential });
} // listAuditLogs 结束

/** 审计导出格式：JSON 默认；CSV 为带表头文本表 */
export type AuditExportFormat = 'json' | 'csv';

/**
 * 导出审计流水：与列表同一套 WHERE 条件，不套分页（后端封顶 5000 条）。
 * 返回 Blob，由视图触发浏览器保存；文件名按格式与本地日期生成。
 */
export async function exportAuditLogs(
  credential: Credential,
  query: AuditLogQuery = {},
  format: AuditExportFormat = 'json',
): Promise<Blob> {
  const params = new URLSearchParams();
  // 与列表端点同一套筛选条件，逐项写入空值跳过
  if (query.action) params.set('action', query.action);
  if (query.target_type) params.set('target_type', query.target_type); // 条件判断：成立时进入该分支
  if (query.target_id) params.set('target_id', query.target_id); // 条件判断：成立时进入该分支
  if (query.actor_id) params.set('actor_id', query.actor_id); // 条件判断：成立时进入该分支
  if (query.result) params.set('result', query.result); // 条件判断：成立时进入该分支
  if (query.from) params.set('from', query.from); // 条件判断：成立时进入该分支
  if (query.to) params.set('to', query.to); // 条件判断：成立时进入该分支
  params.set('format', format);
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  return requestBlob(`/admin/audit-logs/export${suffix}`, credential);
} // exportAuditLogs 结束

export { request }; // 执行当前业务步骤
export * from './api-ops'; // 执行当前业务步骤
export * from './api-shop-admin'; // 独立商城后台写入面：商品 / 优惠码 / 卡密 / VIP 套餐
export * from './api-withdrawals'; // 提现审核：申请队列 / 审核 / 到账 / 创作分成结算
export * from './api-privacy'; // 账号注销：待删除队列 / 清理策略 / 手动触发一轮清理
