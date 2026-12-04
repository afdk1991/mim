/** 健康检查与就绪探针：必须早于门禁，供监控与 CI 探活 */

import { Hono } from 'hono'; // 轻量路由
import type { AppEnv } from '../types.js'; // 上下文类型

export const healthRouter = new Hono<AppEnv>();

/** 存活探针：保持与已上线的 `mim-api.pages.dev/healthz` 完全同形，便于现有探针脚本零改动接管 */
healthRouter.get('/healthz', (c) =>
  c.json({ status: 'ok', service: 'mim-api-cf', runtime: 'cloudflare-workers', d1: true }), // d1 字段由实际绑定保证
);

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
