/**
 * 提现分成 · 用户申请 + 后台审核端点。
 *
 *   GET  /api/v1/wallet/withdrawals                 — 登录；可提现余额快照 + 我的申请列表
 *   POST /api/v1/wallet/withdrawals                 — 登录 + 幂等键；提交提现申请
 *   POST /api/v1/wallet/withdrawals/:id/cancel      — 登录 + 幂等键；撤销 pending 申请
 *
 *   GET  /api/v1/admin/withdrawals?status=          — commerce:write；后台申请队列
 *   POST /api/v1/admin/withdrawals/:id/approve      — commerce:write；审核通过（扣款出账）
 *   POST /api/v1/admin/withdrawals/:id/reject       — commerce:write；驳回（已扣款则原路退回）
 *   POST /api/v1/admin/withdrawals/:id/paid         — commerce:write；标记已打款 + 到账凭证
 *   POST /api/v1/admin/earnings/settle              — commerce:write；结算保护期已满的创作分成
 *
 * 挂载顺序注意：本路由必须在 createCommunityRouter 之前挂到 app 上，
 * 否则社区路由的 /wallet 前缀中间件会先跑一遍幂等，造成重复包装响应。
 */

import { Router } from 'express'; // 路由容器
import { z } from 'zod'; // 入参校验
import { parse } from '../validate.js'; // 统一校验入口
import { idempotency, requireAuth, requirePermission } from '../middleware.js'; // 登录 / 幂等 / RBAC
import { parseLimit } from '../content/shared.js'; // 分页上限解析
import {
  MIN_WITHDRAW_CENTS,
  WITHDRAW_METHODS,
  approveWithdrawal,
  cancelWithdrawal,
  createWithdrawal,
  listAdminWithdrawals,
  listUserWithdrawals,
  markWithdrawalPaid,
  readWithdrawableSnapshot,
  rejectWithdrawal,
  settleCreatorEarnings,
  withdrawalStatusSummary,
} from '../commerce/withdrawal.js'; // 结算与状态机
import type { WithdrawalStatus } from '../commerce/withdrawal.js'; // 状态联合类型
import { auditActor, audited } from '../audit.js'; // 统一审计留痕：提现审核 / 驳回 / 打款
import type { ApiDeps } from '../types.js'; // 依赖容器

/** 提交申请请求体 */
const createBody = z.object({
  amount_cents: z.number().int().positive('提现金额必须为正整数（分）'), // 配置成员
  method: z.enum(WITHDRAW_METHODS), // 配置成员
  account_name: z.string().trim().min(2).max(40), // 配置成员
  account_no: z.string().trim().min(4).max(64), // 配置成员
}); // 代码块结束

/** 后台审核请求体：通过可附备注，驳回必须给原因，打款必须给凭证 */
const approveBody = z.object({ note: z.string().trim().max(200).optional() });
const rejectBody = z.object({ reason: z.string().trim().min(2).max(200) }); // 常量 rejectBody：保存固定配置或一次性派生值
const paidBody = z.object({ payout_ref: z.string().trim().min(2).max(120) }); // 常量 paidBody：保存固定配置或一次性派生值

/** 状态过滤参数：空串表示全部 */
const STATUS_VALUES: WithdrawalStatus[] = ['pending', 'approved', 'rejected', 'paid', 'cancelled'];

/** 解析状态查询参数，非法值按「全部」处理，避免后台筛选手抖直接 400 */
function readStatusFilter(value: unknown): WithdrawalStatus | '' {
  const raw = typeof value === 'string' ? value.trim() : ''; // 常量 raw：保存固定配置或一次性派生值
  return (STATUS_VALUES as string[]).includes(raw) ? (raw as WithdrawalStatus) : ''; // 返回当前函数的处理结果
} // 代码块结束

/** 偏移量：非法值与负数统一回落 0，缺省即第一页 */
function readOffset(value: unknown): number {
  const parsed = Number.parseInt(String(value ?? ''), 10); // 常量 parsed：保存固定配置或一次性派生值
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0; // 返回当前函数的处理结果
} // 代码块结束

/** 操作人标识：引导令牌没有用户主体，统一记为 admin-bootstrap */
function actorOf(req: { adminBootstrap?: boolean; user?: { id: string } | null }): string {
  return req.adminBootstrap === true ? 'admin-bootstrap' : req.user!.id; // 返回当前函数的处理结果
} // 代码块结束

export function createWalletWithdrawalRouter(deps: ApiDeps): Router {
  const router = Router(); // 独立路由实例

  // 用户侧：仅对提现前缀挂登录 + 幂等，避免影响其他 /wallet 端点
  router.use('/wallet/withdrawals', requireAuth, idempotency);

  // 后台侧：队列与审核统一 commerce:write
  router.use('/admin/withdrawals', requirePermission('commerce:write'));
  router.use('/admin/earnings/settle', requirePermission('commerce:write')); // 注册路由处理器

  // ── 用户端 ────────────────────────────────────────────────────────

  router.get('/wallet/withdrawals', (req, res) => {
    const userId = req.user!.id; // 常量 userId：保存固定配置或一次性派生值
    const snapshot = readWithdrawableSnapshot(deps.db, userId); // 常量 snapshot：保存固定配置或一次性派生值
    res.json({
      ...snapshot,
      min_withdraw_cents: MIN_WITHDRAW_CENTS, // 配置成员
      methods: WITHDRAW_METHODS, // 配置成员
      items: listUserWithdrawals(deps.db, userId), // 配置成员
    }); // 代码块结束
  }); // 代码块结束

  router.post('/wallet/withdrawals', (req, res) => {
    const body = parse(createBody, req.body); // 常量 body：保存固定配置或一次性派生值
    const row = createWithdrawal(deps, req.user!.id, {
      amountCents: body.amount_cents, // 配置成员
      method: body.method, // 配置成员
      accountName: body.account_name, // 配置成员
      accountNo: body.account_no, // 配置成员
    }); // 代码块结束
    res.status(201).json({ request: row }); // 执行当前业务步骤
  }); // 代码块结束

  router.post('/wallet/withdrawals/:id/cancel', (req, res) => {
    const row = cancelWithdrawal(deps, req.user!.id, String(req.params.id)); // 常量 row：保存固定配置或一次性派生值
    res.json({ request: row }); // 执行当前业务步骤
  }); // 代码块结束

  // ── 后台审核 ──────────────────────────────────────────────────────

  router.get('/admin/withdrawals', (req, res) => {
    const status = readStatusFilter(req.query.status); // 常量 status：保存固定配置或一次性派生值
    const limit = parseLimit(req.query.limit, 100, 300); // 缺省 100 与旧行为一致，上限 300 防止拉爆
    const summary = withdrawalStatusSummary(deps.db); // 常量 summary：保存固定配置或一次性派生值
    res.json({
      items: listAdminWithdrawals(deps.db, status, limit, readOffset(req.query.offset)), // 配置成员
      summary,
      total: status ? summary[status] : Object.values(summary).reduce((sum, count) => sum + count, 0), // 配置成员
    }); // 代码块结束
  }); // 代码块结束

  router.post('/admin/withdrawals/:id/approve', (req, res) => {
    const body = parse(approveBody, req.body); // 常量 body：保存固定配置或一次性派生值
    const id = String(req.params.id); // 提现申请主键
    const row = audited(deps.db, auditActor(req), { action: 'withdrawal.approve', targetType: 'withdrawal', targetId: id, detail: { note: body.note ?? '' } }, // 审核通过留痕，不落收款账号
      () => approveWithdrawal(deps, id, actorOf(req), body.note ?? '')); // 原业务逻辑
    res.json({ request: row }); // 执行当前业务步骤
  }); // 代码块结束

  router.post('/admin/withdrawals/:id/reject', (req, res) => {
    const body = parse(rejectBody, req.body); // 常量 body：保存固定配置或一次性派生值
    const id = String(req.params.id); // 提现申请主键
    const row = audited(deps.db, auditActor(req), { action: 'withdrawal.reject', targetType: 'withdrawal', targetId: id, detail: { reason: body.reason } }, // 驳回留痕
      () => rejectWithdrawal(deps, id, actorOf(req), body.reason)); // 原业务逻辑
    res.json({ request: row }); // 执行当前业务步骤
  }); // 代码块结束

  router.post('/admin/withdrawals/:id/paid', (req, res) => {
    const body = parse(paidBody, req.body); // 常量 body：保存固定配置或一次性派生值
    const id = String(req.params.id); // 提现申请主键
    const row = audited(deps.db, auditActor(req), { action: 'withdrawal.paid', targetType: 'withdrawal', targetId: id, detail: { payout_ref: body.payout_ref } }, // 打款留痕，凭证号用于对账
      () => markWithdrawalPaid(deps, id, actorOf(req), body.payout_ref)); // 原业务逻辑
    res.json({ request: row }); // 执行当前业务步骤
  }); // 代码块结束

  // 创作分成结算：运营在后台手动触发，也可由定时任务复用同一函数
  router.post('/admin/earnings/settle', (_req, res) => {
    const result = settleCreatorEarnings(deps); // 常量 result：保存固定配置或一次性派生值
    res.json({ ok: true, settled: result.settled, total_cents: result.totalCents }); // 执行当前业务步骤
  }); // 代码块结束

  return router; // 交出可挂载路由
} // 代码块结束
