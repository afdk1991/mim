/**
 * Cloudflare 运行时最小结构化类型。
 * 不依赖 @cloudflare/workers-types，避免测试环境（Node + better-sqlite3 替身）被 Workers 全局类型污染。
 */

/** D1 语句执行元信息：changes 与 last_row_id 用于判断真正落库的行 */
export interface D1Meta {
  changes?: number; // 受影响行数（D1 在 INSERT/UPDATE/DELETE 后给出）
  last_row_id?: number; // 自增主键最后值，仅 AUTOINCREMENT 表有意义
  duration?: number; // 服务端执行耗时（毫秒），排障用
  [key: string]: unknown; // 预留后续新增字段，避免类型收窄导致编译失败
}

/** 绑定后的预编译语句：bind 可链式调用，执行方法一律返回 Promise */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement; // 绑定参数，值按顺序对应 SQL 里的 ?
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>; // 取首行；无行时返回 null
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta?: D1Meta }>; // 取全部行
  run<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta?: D1Meta }>; // 写语句执行
}

/** D1 数据库句柄：prepare 造语句，batch 在一个事务里顺序执行 */
export interface D1Database {
  prepare(query: string): D1PreparedStatement; // 预编译 SQL，参数用 bind 传入
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<Array<{ results: T[]; success: boolean; meta?: D1Meta }>>; // 原子批处理
  exec(query: string): Promise<{ count: number; duration?: number }>; // 多语句脚本执行（DDL / 迁移用）
}

/** Pages / Workers 环境变量与绑定集合 */
export interface Bindings {
  MIM_DB: D1Database; // D1 绑定名与 wrangler.toml 中 [[d1_databases]] binding 保持一致
  MIM_JWT_SECRET?: string; // HS256 签名密钥；未配置时按开发兜底（仅本地调试）
  MIM_CORS_ORIGINS?: string; // 逗号分隔的跨域白名单；未配置则不挂 CORS
  MIM_FORCE_LOGIN?: string; // 0/false/off 关闭门禁，其余视为开启
  MIM_REGISTRATION_ENABLED?: string; // 只有 1 才开放自助注册
  MIM_APP_ENV?: string; // production / preview / development，用于默认值分支
  MIM_MEDIA_PUBLIC_BASE?: string; // 媒体对外基地址（R2 自定义域），未配置时回退相对路径
  [key: string]: unknown; // 其余业务环境变量按需读取，避免每加一个就改类型
}

/** 鉴权通过后挂到上下文的最小用户视图，与 Node 版 AuthUser 字段对齐 */
export interface AuthUser {
  id: string; // 内部主键（uuidv7），令牌 sub
  member_no: string | null; // 对外纯数字 Mim ID
  region: 'cn' | 'global'; // 数据驻留区域
  status: string; // active / pending_deletion / deleted
  display_name: string; // 展示名
  locale: string; // 语言偏好
  timezone: string; // 时区偏好
  is_guest?: number | null; // 历史兼容列
}

/** Hono 上下文变量：请求追踪 ID、当前用户与依赖容器 */
export interface Variables {
  requestId: string; // 每个请求唯一，错误信封与日志共用
  user?: AuthUser; // 可选：公开读接口带令牌时会填充
  adminBootstrap?: boolean; // x-admin-token 引导通道命中标记
}

/** 应用上下文类型别名，路由文件统一 import 该别名 */
export type AppEnv = { Bindings: Bindings; Variables: Variables };
