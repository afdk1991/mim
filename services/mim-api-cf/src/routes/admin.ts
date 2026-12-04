/**
 * 管理端路由占位（CF 版 / `@mim/api-cf`）。
 *
 * 背景：后台管理接口（`/api/v1/admin/*`，共 20+ 模块）尚未迁移到边缘运行时，
 * 现行只在 Node 版 `services/mim-api` 中实现。本文件不做「假装已实现」，也不返回 404
 * （404 会与「路径拼错」混淆，并让匿名门禁断言失去意义），而是明确三分支：
 *   - 匿名（无 Bearer 令牌）→ 401 `AUTH_UNAUTHORIZED`，与 Node 版门禁一致；
 *   - 已认证 → 403 `FEATURE_NOT_AVAILABLE`，说明管理通道在边缘运行时未启用；
 *   - 任何情况下都不返回业务数据，避免前端把空壳误当真实数据。
 *
 * 待后台完成边缘迁移后，删除本占位文件并在 `app.ts` 挂载真实管理路由。
 */

import { Hono } from 'hono'; // 路由容器
import { AppError } from '@mim/core-domain'; // 统一业务异常（错误码 → HTTP 状态由 core-domain 映射）
import { resolveBearerUser } from '../middleware.js'; // Bearer 令牌解析：无令牌 / 过期即抛 401
import type { AppEnv } from '../types.js'; // 上下文类型

/** 管理端占位路由：统一挂在 `/admin/*` 之下 */
export const adminRouter = new Hono<AppEnv>();

// 所有方法与子路径统一处理：读、写都走同一套判定，避免「读放行、写 401」的不一致
adminRouter.all('/admin/*', async (c) => {
  // 解析登录态：无 `Authorization` 头或令牌失效时抛出 401 `AUTH_UNAUTHORIZED`
  const user = await resolveBearerUser(c);
  // 已认证但管理通道未迁移：用 403 `FEATURE_NOT_AVAILABLE` 明确表达「能力未启用」而非「权限不足」
  throw new AppError('FEATURE_NOT_AVAILABLE', `管理接口尚未迁移到边缘运行时（当前身份 ${user.member_no}）；请使用 Node 版后台或等待后续阶段`);
});
