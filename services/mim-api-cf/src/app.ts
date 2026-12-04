/**
 * 应用装配：请求追踪 → CORS → 错误信封 → 健康探针 → 门禁 → 缓存头 → 业务路由 → 404。
 * 与 Node 版 `app.ts` 的挂载顺序保持一致，差别只在路由层从 Express 换成 Hono。
 */

import { Hono } from 'hono'; // 路由与请求分发
import { authGate, cacheHeaders, cors, notFound, onError, requestId } from './middleware.js'; // 公共中间件
import { healthRouter } from './routes/health.js'; // 健康 / 就绪探针
import { siteRouter } from './routes/site.js'; // 站点配置、站点选项、外观与页面区块
import { communityRouter } from './routes/community.js'; // 社区 / 圈子 / 付费资产的公开读
import { contentRouter } from './routes/content.js'; // 公告、更新日志与统一内容流
import { catalogRouter } from './routes/catalog.js'; // 商城目录与部署汇总
import { authRouter } from './routes/auth.js'; // 鉴权：验证码 / 登录 / 注册 / 刷新 / 登出
import { meRouter } from './routes/me.js'; // 个人中心：资料、注销、导出
import { communityWriteRouter } from './routes/community-write.js'; // 社区写操作：发帖 / 回复 / 点赞 / 收藏 / 举报
import { commerceRouter } from './routes/commerce.js'; // 交易：购物车 / 订单 / 钱包 / 支付
import { imRouter } from './routes/im.js'; // IM 轮询降级
import { mediaRouter } from './routes/media.js'; // 媒体存储抽象（R2 就绪前明确不可用）
import { adminRouter } from './routes/admin.js'; // 管理端占位：匿名 401、已认证 403（未迁移不装可用）
import type { AppEnv } from './types.js'; // 上下文类型

/** 构建应用实例；测试可直接调用 app.request 并注入临时 Bindings */
export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', requestId); // 必须最先挂：错误信封依赖 requestId
  app.use('*', cors); // 跨域白名单按环境变量放行
  app.onError(onError); // 统一错误信封

  app.route('/api/v1', healthRouter); // 探针先于门禁注册
  app.get('/healthz', (c) => c.json({ status: 'ok', service: 'mim-api-cf', runtime: 'cloudflare-workers', d1: true })); // 兼容旧的根路径探针
  app.get('/health', (c) => c.json({ status: 'ok' })); // 根路径别名
  app.get('/ready', async (c) => {
    try {
      await c.env.MIM_DB.prepare('SELECT 1 AS ok').first(); // 同 /api/v1/ready 的判定
      return c.json({ status: 'ready' });
    } catch {
      return c.json({ status: 'unavailable' }, 503);
    }
  });

  app.use('/api/v1/*', authGate); // 全站门禁：匿名可读 + 写操作拦截
  app.use('/api/v1/*', cacheHeaders); // 公开读缓存头

  app.route('/api/v1', siteRouter); // /site/config、/site/options、/appearance、/pages/:page
  app.route('/api/v1', authRouter); // /auth/code、/auth/login、/auth/register、/auth/password、/auth/refresh、/auth/logout、/auth/channels
  app.route('/api/v1', meRouter); // /me、PATCH /me、/me/deletion、/me/cancel-deletion、/me/export
  app.route('/api/v1', adminRouter); // /admin/*：门禁占位（匿名 401、已认证 403），真实管理路由待迁移
  app.route('/api/v1', communityWriteRouter); // 社区写操作
  app.route('/api/v1', commerceRouter); // 交易域
  app.route('/api/v1', imRouter); // IM 轮询
  app.route('/api/v1', mediaRouter); // 媒体抽象
  app.route('/api/v1', communityRouter); // /community/*、/circles/*、/assets*
  app.route('/api/v1', contentRouter); // /announcements、/releases、/content/items
  app.route('/api/v1', catalogRouter); // /mall/*、/deployments/*

  app.notFound(notFound); // 兜底 404
  return app;
}

