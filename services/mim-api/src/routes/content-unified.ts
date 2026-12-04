/**
 * 统一内容与消息只读接口（2026-11-14 P0-B 第 1 步）
 *
 * 与 P0-A 同样的策略：新开独立命名空间，旧路由（/community/*、/circles/*、/im/*、/community/dm/*）一份不动。
 *   GET /content/items                          全站统一内容流（公开只读）
 *   GET /messaging/conversations                我的会话（登录，IM 会话 + 私信合并）
 *   GET /messaging/conversations/:id/messages   会话内消息（登录 + 必须是会话成员）
 */

import { Router } from 'express'; // 路由容器
import { AppError } from '@mim/core-domain'; // 统一错误信封
import { requireAuth } from '../middleware.js'; // 登录校验
import { countContentItems, getPublicContentItem, listContentItems, listConversationMessages, listConversations } from '../content/unified.js'; // 统一查询
import { parseLimit, parseOffset } from '../content/shared.js'; // 公开列表分页参数解析
import { pathParam } from '../utils.js'; // 安全路径参数：拒绝数组与缺失值
import type { ApiDeps } from '../types.js'; // 依赖注入

/** 内容形态合法枚举：与回填可产生的 kind 取值一致；未在枚举内的筛选参数按 400 拒绝。 */
const CONTENT_KINDS = ['text', 'video', 'gallery', 'series', 'qa', 'poll', 'notice', 'post'] as const;

export function createContentUnifiedRouter(deps: ApiDeps): Router {
  const router = Router(); // 独立 router

  router.get('/content/items', (req, res) => {
    const rawKind = typeof req.query.kind === 'string' ? req.query.kind.trim() : ''; // 形态过滤原始值（text / video / notice …）
    if (rawKind && !CONTENT_KINDS.includes(rawKind as (typeof CONTENT_KINDS)[number])) { // 条件判断：成立时进入该分支
      throw new AppError('VALIDATION_FAILED', '内容形态非法', { param: 'kind', allowed: [...CONTENT_KINDS] }); // 非法枚举 400，不落到 SQL 模糊匹配
    } // 条件分支：枚举校验收尾
    const kind = rawKind || undefined; // 空串回落不过滤
    const containerId = typeof req.query.container_id === 'string' ? req.query.container_id : undefined; // 板块 / 圈子过滤
    const limit = parseLimit(req.query.limit, 50, 200); // 分页条数：默认 50、上限 200，非法值回落默认
    const offset = parseOffset(req.query.offset); // 分页偏移：0 起算
    const items = listContentItems(deps.db, { kind, containerId, limit, offset }); // 公开查询
    const total = countContentItems(deps.db, { kind, containerId }); // 同过滤条件下的真实 COUNT(*)，不再用 items.length 假计数
    res.json({ items, total, offset, limit }); // 返回统一内容流：total / offset / limit 与既有列表包装一致
  });

  /** 统一内容快照详情：不存在 / 未发布均回 404；付费墙与媒体地址仍以源端点为准，本端点不发明新的预览规则。 */
  router.get('/content/items/:id', (req, res) => {
    const id = pathParam(req, 'id'); // 路径参数收敛，非字符串直接 400
    const item = getPublicContentItem(deps.db, id); // 可见性过滤后取快照投影
    res.json({ item }); // 返回统一内容快照
  });

  router.use('/messaging', requireAuth); // 消息属个人数据，必须先登录

  router.get('/messaging/conversations', (req, res) => {
    const user = req.user!; // 当前用户
    const limit = Number(req.query.limit ?? 50); // 分页
    const items = listConversations(deps.db, user.id, Number.isFinite(limit) ? limit : 50); // 合并 IM + 私信
    res.json({ items, total: items.length }); // 返回会话列表
  });

  router.get('/messaging/conversations/:id/messages', (req, res) => {
    const user = req.user!; // 当前用户
    const limit = Number(req.query.limit ?? 100); // 分页
    const items = listConversationMessages(deps.db, req.params.id, user.id, Number.isFinite(limit) ? limit : 100); // 成员校验在查询内完成
    if (!items) throw new AppError('NOT_FOUND', '会话不存在', { id: req.params.id }); // 非成员与不存在同响应
    res.json({ items, total: items.length }); // 返回消息
  });

  return router; // 交回 app 装配
}
