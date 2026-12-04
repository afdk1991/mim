/** 健康检查与就绪探针：必须早于门禁，供监控与 CI 探活 */

import { Hono } from 'hono'; // 轻量路由
import type { Context } from 'hono'; // 上下文类型（供根路径复用同一处理函数）
import type { AppEnv } from '../types.js'; // 上下文类型

export const healthRouter = new Hono<AppEnv>();

/**
 * 存活探针处理函数：`/api/v1/healthz` 与根路径 `/healthz` 共用，避免两处口径分叉。
 */
export async function healthz(c: Context<AppEnv>): Promise<Response> {
  try {
    await c.env.MIM_DB.prepare('SELECT 1 AS ok').first(); // 最轻量真实查询，验证绑定可用
    return c.json({ status: 'ok', service: 'mim-api-cf', runtime: 'cloudflare-workers', d1: true }); // 绑定可用
  } catch (err) {
    console.error('[healthz] D1 不可用', err); // 明细只进日志，不外泄连接信息
    return c.json({ status: 'degraded', service: 'mim-api-cf', runtime: 'cloudflare-workers', d1: false }, 503); // 明确降级
  }
}

/**
 * 存活探针：真查一次 D1 再回报 `d1` 字段。
 *
 * 2026-12-04 教训：本路由曾把 `d1: true` 写成常量，而 CI 从仓库根目录发布 Pages 时
 * 读不到 `services/mim-api-cf/wrangler.toml`，D1 绑定缺失 —— 探针照样回 `d1:true` 200，
 * 只有真正查库的接口 500，误判成「服务正常」。因此改为连一次库：
 * 绑定缺失或查询失败 → HTTP 503 + `d1:false`，让探针和 CI 立刻变红。
 */
healthRouter.get('/healthz', healthz);

/** Node 版的根路径 /health 别名：只回报生存状态，不暴露服务名与版本 */
healthRouter.get('/health', (c) => c.json({ status: 'ok' }));

/** 就绪探针：真查一次 D1，确认绑定可用 */
healthRouter.get('/ready', async (c) => {
  try {
    await c.env.MIM_DB.prepare('SELECT 1 AS ok').first(); // 最轻量真实查询
    return c.json({ status: 'ready' });
  } catch (err) {
    console.error('[ready] D1 不可用', err); // 明细只进日志
    return c.json({ status: 'unavailable' }, 503);
  }
});
