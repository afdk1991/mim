/**
 * 实名审核路由：本人提交 / 状态查询 + 管理端待审队列与审核流转。
 *
 * 端点一览（统一挂在 /api/v1 下）：
 *   POST   /auth/realname/submit    本人提交实名（需登录；明文不入库）
 *   GET    /auth/realname/status    本人查询审核状态（需登录）
 *   GET    /admin/realname/queue     管理端待审队列（权限：user:read）
 *   POST   /admin/realname/:id/review 管理端通过 / 驳回（权限：rbac:write）
 *
 * 未接入第三方核验服务时记录 provider='manual'，全部进入人工队列。
 */

import { Router } from 'express'; // 独立路由实例
import { z } from 'zod'; // 请求体校验
import { parse } from '../validate.js'; // zod 校验包装
import { requireAuth } from '../middleware.js'; // 本人端点登录态
import { requirePermission } from '../middleware.js'; // 管理端点 RBAC 门禁
import { audited, auditActor } from '../audit.js'; // 统一审计留痕：实名审核通过 / 驳回必须留痕
import { clockOf } from '../domain.js'; // 可注入时钟
import { // 引入依赖、类型或本地模块绑定
  getMyRealname, // 本人状态查询
  listRealnames, // 实名队列（筛选 + 分页）
  countRealnames, // 队列总数
  reviewRealname, // 审核流转
  submitRealname, // 提交实名
  type RealnameIdType, // 证件类型
} from '../realname.js'; // 实名数据层
import type { ApiDeps } from '../types.js'; // 依赖容器

/** 提交请求体：证件号明文只在本次请求内存存在，落库仅留摘要与后四位 */
const submitBody = z.object({ // 字段白名单
  id_type: z.enum(['id_card', 'passport', 'other']), // 证件类型
  name: z.string().min(2).max(30), // 真实姓名
  id_number: z.string().min(1).max(32), // 仅限长度，格式由数据层统一判 REALNAME_INVALID
}); // submitBody 结束

/** 审核请求体：decision 二选一，驳回原因按数据层规则校验必填 */
const reviewBody = z.object({ // 字段白名单
  decision: z.enum(['approve', 'reject']), // 通过 / 驳回
  reason: z.string().max(200).optional(), // 驳回原因
}); // reviewBody 结束

/** 取实名摘要密钥：可选独立机密，缺省回退 JWT 密钥 */
function digestSecret(deps: ApiDeps): string { // 与数据层 HMAC 口径一致
  return (deps.env.MIM_REALNAME_SECRET ?? '').trim() || deps.jwtSecret; // 优先独立机密
} // digestSecret 结束

/** 组装实名路由工厂：测试自建 mini app 时直接挂载本路由 */
export function createRealnameRouter(deps: ApiDeps): Router { // 依赖显式注入
  const router = Router(); // 独立路由实例

  router.post('/auth/realname/submit', requireAuth, (req, res) => { // 本人提交
    const body = parse(submitBody, req.body ?? {}); // 校验请求体
    const now = clockOf(deps); // 统一取时
    const view = submitRealname( // 写入摘要与脱敏片段
      deps.db, // 数据库句柄
      digestSecret(deps), // HMAC 密钥
      deps.env, // 读审核通道配置
      req.user!.id, // 归属用户
      { idType: body.id_type as RealnameIdType, name: body.name, idNumber: body.id_number }, // 入参
      now, // 提交时间
    ); // submitRealname 结束
    res.status(201).json(view); // 回显脱敏视图
  }); // 结束 POST /auth/realname/submit

  router.get('/auth/realname/status', requireAuth, (req, res) => { // 本人状态
    const view = getMyRealname(deps.db, req.user!.id); // 查本人记录
    res.json({ record: view }); // 未提交为 null，前端据此展示表单
  }); // 结束 GET /auth/realname/status

  router.get('/admin/realname/queue', requirePermission('user:read'), (req, res) => { // 实名队列：状态筛选 + 分页 + 真实 total
    const status = typeof req.query.status === 'string' ? req.query.status : ''; // 状态筛选，缺省全部；脱敏口径不变
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50)); // 每页条数 1-200，沿用 50 缺省
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0); // 偏移量不为负
    const queue = listRealnames(deps.db, { status: status || undefined, limit, offset }); // 当页队列条目
    const total = countRealnames(deps.db, status || undefined); // 同条件真实总数
    res.json({ queue, total, offset, limit }); // 队列条目（脱敏字段）+ 总数 + 分页回显
  }); // 结束 GET /admin/realname/queue

  router.post('/admin/realname/:id/review', requirePermission('rbac:write'), (req, res) => { // 审核流转
    const body = parse(reviewBody, req.body ?? {}); // 校验请求体
    const recordId = String(req.params.id ?? ''); // 路径参数收敛为字符串
    const now = clockOf(deps); // 统一取时
    const reviewerId = req.adminBootstrap === true ? 'admin-bootstrap' : req.user!.id; // 引导通道标记操作人
    const view = audited(deps.db, auditActor(req), { // 审核流转与审计同属一次敏感操作
      action: body.decision === 'approve' ? 'realname.approve' : 'realname.reject', // 动作码：通过 / 驳回分列
      targetType: 'realname_record', // 对象类型
      targetId: recordId, // 对象主键：实名记录 ID
      detail: { decision: body.decision, reason: body.reason ?? null }, // 明细：结论与驳回原因，不落姓名 / 证件号
    }, () => reviewRealname(deps.db, recordId, body.decision, body.reason ?? null, reviewerId, now)); // 执行流转
    res.json(view); // 回读最新视图
  }); // 结束 POST /admin/realname/:id/review

  return router; // 交出可挂载路由
} // createRealnameRouter 结束
