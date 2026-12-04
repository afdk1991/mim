/** 后台管理控制面（RBAC）：角色 / 权限 / 用户角色授权的读写端点，全部按细粒度权限点鉴权 */

import { Router } from 'express'; // 路由工厂：产出可挂到 /api/v1 的 Router 实例
import { z } from 'zod'; // 声明式请求体校验，统一经 parse 转译为 VALIDATION_FAILED
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常 + 主键生成器（手工建号与口令行都要独立主键）
import { hashPassword, normalizeIdentity } from '../auth.js'; // 口令慢哈希与身份归一，与自助注册同一口径
import { createUser } from '../identity.js'; // 唯一建号入口，禁止绕过它直接写 users 表
import { RBAC_PERMISSIONS } from '../db.js'; // 内置权限点清单：超管引导通道直接回显全量权限
import { clockOf } from '../domain.js'; // 统一时钟：测试可注入固定时间，避免断言抖动
import { loadPermissions, requirePermission } from '../middleware.js'; // 实时权限加载 + 细粒度权限门禁
import { parse } from '../validate.js'; // zod 校验包装：失败抛 VALIDATION_FAILED 并透出 issues
import { csvEscape, jsonParse, pathParam } from '../utils.js'; // JSON 文本容错解析 + 路径参数类型收敛 + CSV 转义
import { runPriceBatch, listBatches, getBatch, rollbackBatch } from '../commerce/price-batch.js'; // 批量改价：执行 / 列表 / 回滚
import { auditActor, audited, writeAudit } from '../audit.js'; // 统一审计留痕：操作人 / 动作 / 对象 / 结果
import type { AuditLogRow } from '../audit.js'; // 审计查询行结构
import type { ApiDeps, Db } from '../types.js'; // 依赖容器与数据库连接类型，仅编译期引用

/** permissions 表行结构：列名与 schema.sql 严格一一对应 */
interface PermissionRow {
  code: string; // 权限码，如 commerce:write
  name_i18n: string; // 多语言名称 JSON 文本
  description_i18n: string; // 多语言描述 JSON 文本
  builtin: number; // 1 表示内置权限点，后台不可删除
  created_at: string; // 创建时间（ISO-8601）
  updated_at: string; // 最近更新时间（ISO-8601）
} // PermissionRow 结束

/** roles 表行结构：列名与 schema.sql 严格一一对应 */
interface RoleRow {
  code: string; // 角色码，如 superadmin
  name_i18n: string; // 多语言名称 JSON 文本
  description_i18n: string; // 多语言描述 JSON 文本
  builtin: number; // 1 表示内置角色，名称/描述不可改、不可删
  created_at: string; // 创建时间（ISO-8601）
  updated_at: string; // 最近更新时间（ISO-8601）
} // RoleRow 结束

/** role_permissions 关联行结构：只取需要的两列 */
interface RolePermissionRow {
  role_code: string; // 角色码
  permission_code: string; // 权限码
} // RolePermissionRow 结束

/** user_roles 关联行结构：授权审计信息一并取出 */
interface UserRoleRow {
  user_id: string; // 被授权用户 ID
  role_code: string; // 授予的角色码
  granted_by: string; // 授权人（用户 ID 或 bootstrap 表示超管引导通道）
  created_at: string; // 授权时间（ISO-8601）
} // UserRoleRow 结束

/** users 表对外视图行结构：只取后台列表需要的列，不暴露手机号等敏感字段 */
interface UserListRow {
  id: string; // 用户主键
  region: string; // 所属区域 cn / global
  status: string; // 账号状态 active / pending_deletion / deleted
  display_name: string; // 展示名，可能为空串
  locale: string; // 语言偏好，如 zh-CN
  timezone: string; // 时区，如 Asia/Shanghai
  created_at: string; // 注册时间（ISO-8601）
  updated_at: string; // 最近更新时间（ISO-8601）
} // UserListRow 结束

/** 角色对外视图：把下划线列名与 JSON 文本翻译成前端友好的结构 */
interface RoleView {
  code: string; // 角色码
  name: Record<string, string>; // 多语言名称对象
  description: Record<string, string>; // 多语言描述对象
  builtin: boolean; // 是否内置角色
  permissions: string[]; // 该角色当前拥有的权限码集合
  created_at: string; // 创建时间
  updated_at: string; // 最近更新时间
} // RoleView 结束

/** 多语言映射入参：键为语言标签，值为文案；空对象无意义故一并拒绝 */
const i18nSchema = z
  .record(z.string(), z.string()) // zod v4 的 record 要求显式声明键与值类型
  .refine((value) => Object.keys(value).length > 0, { message: '多语言名称不能为空' }); // 至少一条文案，避免写入空壳

/** 新建角色入参：code 采用小写字母开头的短横线命名，便于 URL 与前端路由直接使用 */
const roleCreateSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_-]{2,31}$/, 'code must match ^[a-z][a-z0-9_-]{2,31}$'), // 3-32 位，首字符小写字母
  name: i18nSchema, // 角色名称，必填
  description: i18nSchema.optional(), // 角色描述，选填
  permissions: z.array(z.string()).default([]), // 初始权限码，默认空数组（先建角色后配权限也可）
}); // roleCreateSchema 结束

/** 修改角色入参：至少提供 name 或 description 之一，避免空 PATCH 产生无意义写库 */
const roleUpdateSchema = z
  .object({ // 执行当前业务步骤
    name: i18nSchema.optional(), // 可选新名称
    description: i18nSchema.optional(), // 可选新描述
  }) // 基础对象定义结束
  .refine((value) => value.name !== undefined || value.description !== undefined, { // 执行当前业务步骤
    message: '名称与描述至少填写一项', // 空 PATCH 视为参数错误而非静默成功
  }); // refine 结束

/** 整体替换角色权限入参 */
const rolePermissionsSchema = z.object({
  permissions: z.array(z.string()), // 允许空数组，表示清空该角色全部权限
}); // rolePermissionsSchema 结束

/** 给用户授予角色入参 */
const userRoleGrantSchema = z.object({
  role_code: z.string().min(1), // 角色码必填，存在性在处理器内单独校验以返回 404
}); // userRoleGrantSchema 结束

/** 用户列表查询参数：q / role / limit / offset 全部走 coerce，容忍 query 里的字符串形态 */
const userListQuerySchema = z.object({
  q: z.string().trim().max(64).optional(), // 关键字，最长 64 字符，避免超长 LIKE 拖慢查询
  role: z.string().trim().min(1).max(40).optional(), // 角色码精确筛选；非法角色码由 EXISTS 空集兜底，不报错
  limit: z.coerce.number().int().min(1).max(100).default(20), // 每页条数，上限 100 防止大页拖库
  offset: z.coerce.number().int().min(0).default(0), // 偏移量，负数直接判参数错误
}); // userListQuerySchema 结束

/** 把 permissions 表行翻译成对外结构 */
function toPermissionView(row: PermissionRow) {
  return { // 返回前端可直接渲染的对象
    code: row.code, // 权限码
    name: jsonParse<Record<string, string>>(row.name_i18n) ?? {}, // 名称 JSON 容错解析，脏数据降级为空对象
    description: jsonParse<Record<string, string>>(row.description_i18n) ?? {}, // 描述 JSON 容错解析
    builtin: row.builtin === 1, // 数值 0/1 转布尔，前端按此禁用删除按钮
    created_at: row.created_at, // 创建时间
    updated_at: row.updated_at, // 更新时间
  }; // 视图对象结束
} // toPermissionView 结束

/** 查询单个角色的完整视图（含权限码集合）；不存在返回 null 由调用方决定错误码 */
function loadRoleView(db: Db, code: string): RoleView | null {
  const row = db // 常量 row：保存固定配置或一次性派生值
    .prepare( // 执行当前业务步骤
      `SELECT code, name_i18n, description_i18n, builtin, created_at, updated_at
         FROM roles WHERE code = ?`, // 按主键精确取一行，避免全表扫描
    ) // 执行当前业务步骤
    .get(code) as RoleRow | undefined; // get 返回 undefined 表示角色不存在
  if (!row) return null; // 不存在时提前返回，交由调用方抛 NOT_FOUND
  const permissionRows = db // 常量 permissionRows：保存固定配置或一次性派生值
    .prepare( // 执行当前业务步骤
      `SELECT permission_code FROM role_permissions WHERE role_code = ? ORDER BY permission_code`, // 按权限码排序保证输出稳定
    ) // 执行当前业务步骤
    .all(code) as Array<{ permission_code: string }>; // 只取权限码列，减少数据传输
  return { // 返回当前函数的处理结果
    code: row.code, // 角色码
    name: jsonParse<Record<string, string>>(row.name_i18n) ?? {}, // 名称 JSON 容错解析
    description: jsonParse<Record<string, string>>(row.description_i18n) ?? {}, // 描述 JSON 容错解析
    builtin: row.builtin === 1, // 是否为内置角色
    permissions: permissionRows.map((item) => item.permission_code), // 拍平成字符串数组
    created_at: row.created_at, // 创建时间
    updated_at: row.updated_at, // 更新时间
  }; // RoleView 结束
} // loadRoleView 结束

/** 校验权限码是否全部存在，返回不存在的那部分（空数组代表全部合法） */
function unknownPermissionCodes(db: Db, codes: string[]): string[] {
  if (codes.length === 0) return []; // 空集合无需查库，直接判定合法
  const known = new Set( // 常量 known：保存固定配置或一次性派生值
    (db.prepare(`SELECT code FROM permissions`).all() as Array<{ code: string }>).map((row) => row.code), // 一次性取出全部已知权限码建集合
  ); // 集合查表为 O(1)，避免循环内逐条查库
  return codes.filter((code) => !known.has(code)); // 过滤出不存在的权限码
} // unknownPermissionCodes 结束

/** 取用户已授予的角色码列表 */
function loadUserRoleCodes(db: Db, userId: string): string[] {
  const rows = db // 常量 rows：保存固定配置或一次性派生值
    .prepare(`SELECT role_code FROM user_roles WHERE user_id = ? ORDER BY role_code`) // 排序保证响应稳定便于断言
    .all(userId) as Array<{ role_code: string }>; // 只关心角色码
  return rows.map((row) => row.role_code); // 拍平成字符串数组
} // loadUserRoleCodes 结束

/** 判断用户是否存在（含软删除用户，后台仍可查历史） */
function userExists(db: Db, userId: string): boolean {
  const row = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId) as { id: string } | undefined; // 主键查询开销极低
  return row !== undefined; // 命中即存在
} // userExists 结束

/** 判断角色是否存在，返回其内置标记 */
function loadRoleMeta(db: Db, code: string): { code: string; builtin: number } | null {
  const row = db.prepare(`SELECT code, builtin FROM roles WHERE code = ?`).get(code) as // 常量 row：保存固定配置或一次性派生值
    | { code: string; builtin: number } // 执行当前业务步骤
    | undefined; // 只取判定所需的两列
  return row ?? null; // 统一 null 语义，避免 undefined 泄漏到调用方
} // loadRoleMeta 结束

export function createAdminRouter(deps: ApiDeps): Router { // 导出函数 createAdminRouter：对外暴露的调用入口
  const router = Router(); // 创建独立 Router，避免影响其它命名空间的路由注册顺序
  const db = deps.db; // 依赖提升为局部变量，处理器内少一次属性访问

  // ── 当前身份：给后台首屏回显「我是谁、我有哪些权限」 ────────────────────────────

  router.get('/admin/me', requirePermission('rbac:read'), (req, res) => { // 执行当前业务步骤
    // 三个内置角色均含 rbac:read，因此该端点对全部合法后台身份开放
    if (req.adminBootstrap === true) {
      // 超管引导通道（x-admin-token）没有对应真实用户，用内置全量权限代替
      res.json({
        bootstrap: true, // 标记本次身份来自引导令牌
        user: null, // 无真实用户主体
        roles: ['superadmin'], // 视作超级管理员
        permissions: RBAC_PERMISSIONS.map((permission) => permission.code), // 全量权限码
      }); // 响应体结束
      return; // 引导通道分支处理完毕，直接返回
    } // if 结束：引导通道分支
    const user = req.user!; // requirePermission 已保证此处存在真实用户
    res.json({ // 执行当前业务步骤
      bootstrap: false, // 常规 Bearer 身份
      user, // 回显 AuthUser（不含敏感字段）
      roles: loadUserRoleCodes(db, user.id), // 该用户实际授予的角色
      permissions: [...loadPermissions(db, user.id)].sort(), // 实时计算的有效权限，撤销后立即消失
    }); // 响应体结束
  }); // GET /admin/me 结束

  // ── 后台概览：纯既有表 COUNT / SUM 聚合，不发明新财务口径 ──────────────────────

  /** 取一行 COUNT(*) 聚合，空表兜底 0 */
  function countOne(sql: string, ...params: unknown[]): number { // 只读计数辅助
    const row = db.prepare(sql).get(...params) as { n: number | null } | undefined; // 取聚合行
    return row?.n ?? 0; // NULL 聚合结果兜底为 0
  } // countOne 结束

  /**
   * GET /admin/overview — 后台首屏业务统计（用户 / 订单 / 成交额 / 各待办队列计数）。
   * 权限：rbac:read（三个内置角色均持有，与 /admin/me 同门禁）。
   *
   * 口径暂定项（B-25，待产品 / 财务确认）：GMV 取数表暂按统一 `orders` 表，
   * 状态范围 `paid` + `delivered`，金额 `SUM(payable_cents)`；退款（refunded）
   * 不计入本 GMV 桶，沿用既有个人 summary（commerce/unified.ts）的已支付口径。
   * 待办队列各计数口径与对应后台列表一致，不在此处重新定义状态机。
   */
  router.get('/admin/overview', requirePermission('rbac:read'), (_req, res) => {
    const active = countOne("SELECT COUNT(*) AS n FROM users WHERE status = 'active'"); // 在职用户
    const pendingDeletion = countOne("SELECT COUNT(*) AS n FROM users WHERE status = 'pending_deletion'"); // 待注销
    const ordersTotal = countOne('SELECT COUNT(*) AS n FROM orders'); // 统一订单总数
    const ordersPaid = countOne("SELECT COUNT(*) AS n FROM orders WHERE status IN ('paid','delivered')"); // 已支付口径含已发货
    const ordersDelivered = countOne("SELECT COUNT(*) AS n FROM orders WHERE status = 'delivered'"); // 已签收
    const gmvRow = db.prepare(
      "SELECT COALESCE(SUM(payable_cents), 0) AS n FROM orders WHERE status IN ('paid','delivered')",
    ).get() as { n: number }; // GMV：仅 paid/delivered 桶，金额单位分
    const todos = { // 各待办队列计数，状态口径与对应后台队列端点一致
      boards: countOne("SELECT COUNT(*) AS n FROM community_boards WHERE status = 'pending'"), // 待审板块
      // 待发货：已支付实物订单且未建发货单，口径同 /admin/shop/orders 的 to_ship 筛选
      to_ship: countOne(
        `SELECT COUNT(*) AS n FROM shop_orders o
           LEFT JOIN shipments s ON s.order_id = o.id
          WHERE o.status = 'paid' AND o.delivery_kind = 'physical' AND s.id IS NULL`,
      ), // 待发货实物单
      after_sales: countOne("SELECT COUNT(*) AS n FROM after_sales_requests WHERE status = 'pending'"), // 待售后
      withdrawals: countOne("SELECT COUNT(*) AS n FROM withdrawal_requests WHERE status IN ('pending','approved')"), // 处理中提现
      realname: countOne("SELECT COUNT(*) AS n FROM realname_records WHERE status = 'pending'"), // 待实名审核
      reports: countOne("SELECT COUNT(*) AS n FROM content_reports WHERE status = 'pending'"), // 待处理举报
      appeals: countOne("SELECT COUNT(*) AS n FROM community_appeals WHERE status = 'pending'"), // 待处理申诉
      pending_deletion: pendingDeletion, // 待注销（与 users.pending_deletion 同源）
    }; // todos 结束
    res.json({ // 概览响应：金额单位一律分
      users: { active, pending_deletion: pendingDeletion }, // 用户分组
      orders: { total: ordersTotal, paid: ordersPaid, delivered: ordersDelivered }, // 订单分组
      gmv_cents: gmvRow.n, // 成交额（分，口径见上方 B-25 暂定说明）
      todos, // 待办分组
    }); // 响应体结束
  }); // GET /admin/overview 结束

  // ── 权限点：只读，内置清单由种子维护 ──────────────────────────────────────────

  router.get('/admin/permissions', requirePermission('rbac:read'), (_req, res) => { // 执行当前业务步骤
    const rows = db // 常量 rows：保存固定配置或一次性派生值
      .prepare( // 执行当前业务步骤
        `SELECT code, name_i18n, description_i18n, builtin, created_at, updated_at
           FROM permissions ORDER BY code`, // 按权限码排序，前端勾选矩阵顺序稳定
      ) // 执行当前业务步骤
      .all() as PermissionRow[]; // 权限点总量很小，一次性全取
    res.json({ permissions: rows.map(toPermissionView) }); // 统一包一层 permissions 字段便于前端解构
  }); // GET /admin/permissions 结束

  // ── 角色：读列表 / 建 / 改 / 删 / 权限替换 ───────────────────────────────────

  router.get('/admin/roles', requirePermission('rbac:read'), (_req, res) => { // 执行当前业务步骤
    const roleRows = db // 常量 roleRows：保存固定配置或一次性派生值
      .prepare( // 执行当前业务步骤
        `SELECT code, name_i18n, description_i18n, builtin, created_at, updated_at
           FROM roles ORDER BY builtin DESC, code`, // 内置角色置顶，其余按字母序
      ) // 执行当前业务步骤
      .all() as RoleRow[]; // 角色数量有限，全量返回
    const mappingRows = db // 常量 mappingRows：保存固定配置或一次性派生值
      .prepare(`SELECT role_code, permission_code FROM role_permissions`) // 一次取出全部映射，避免 N+1 查询
      .all() as RolePermissionRow[]; // 映射总量 = 角色数 × 权限数，规模很小
    const permissionMap = new Map<string, string[]>(); // 角色码 → 权限码数组
    for (const mapping of mappingRows) { // 循环：逐项遍历集合并执行相同处理
      // 逐条归档到对应角色
      const list = permissionMap.get(mapping.role_code) ?? []; // 不存在则初始化空数组
      list.push(mapping.permission_code); // 追加权限码
      permissionMap.set(mapping.role_code, list); // 回写映射
    } // for 结束：权限映射归集完毕
    const roles: RoleView[] = roleRows.map((row) => ({ // 常量 roles：保存固定配置或一次性派生值
      code: row.code, // 角色码
      name: jsonParse<Record<string, string>>(row.name_i18n) ?? {}, // 名称 JSON 容错解析
      description: jsonParse<Record<string, string>>(row.description_i18n) ?? {}, // 描述 JSON 容错解析
      builtin: row.builtin === 1, // 是否内置
      permissions: permissionMap.get(row.code) ?? [], // 该角色的权限码集合
      created_at: row.created_at, // 创建时间
      updated_at: row.updated_at, // 更新时间
    })); // map 结束
    res.json({ roles }); // 统一包一层 roles 字段
  }); // GET /admin/roles 结束

  router.post('/admin/roles', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const body = parse(roleCreateSchema, req.body); // 先校验入参形态，非法直接 400
    if (loadRoleMeta(db, body.code)) { // 条件分支：按判断结果选择后续处理路径
      // 主键冲突（含与内置角色同名）统一按 CONFLICT 处理
      throw new AppError('CONFLICT', '角色标识已存在', { code: body.code }); // 409 让前端提示换一个码
    } // if 结束：角色码占用检查
    const permissionCodes = [...new Set(body.permissions)]; // 去重，避免 PRIMARY KEY 冲突刷屏
    const unknown = unknownPermissionCodes(db, permissionCodes); // 校验权限码是否都已存在
    if (unknown.length > 0) { // 条件分支：按判断结果选择后续处理路径
      // 引用不存在的权限点属于入参错误，不是服务端故障
      throw new AppError('VALIDATION_FAILED', '存在未知的权限标识', { unknown }); // 400 并回传非法清单
    } // if 结束：权限码合法性检查
    const now = clockOf(deps); // 统一时间源，事务内所有写入共用同一时刻
    const createRole = db.transaction(() => { // 常量 createRole：保存固定配置或一次性派生值
      // 角色与权限映射必须同批生效，避免出现「有角色无权限」的中间态
      db.prepare(
        `INSERT INTO roles (code, name_i18n, description_i18n, builtin, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`, // builtin 固定 0：后台创建的角色一律非内置
      ).run(body.code, JSON.stringify(body.name), JSON.stringify(body.description ?? {}), now, now); // 写入角色主体
      const insertMapping = db.prepare( // 常量 insertMapping：保存固定配置或一次性派生值
        `INSERT OR IGNORE INTO role_permissions (role_code, permission_code, created_at) VALUES (?, ?, ?)`, // 已去重，OR IGNORE 仅作兜底
      ); // prepare 结束
      for (const permissionCode of permissionCodes) { // 循环：逐项遍历集合并执行相同处理
        // 逐条建立角色与权限的映射
        insertMapping.run(body.code, permissionCode, now); // 绑定角色码、权限码与时间
      } // for 结束：权限映射写入完毕
    }); // 事务函数准备完成
    createRole(); // 执行事务
    res.status(201).json({ role: loadRoleView(db, body.code) }); // 回传创建后的完整角色，前端免二次请求
  }); // POST /admin/roles 结束

  router.patch('/admin/roles/:code', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const code = pathParam(req, 'code'); // 取路径参数并收敛为 string
    const meta = loadRoleMeta(db, code); // 先确认角色存在
    if (!meta) { // 条件分支：按判断结果选择后续处理路径
      // 不存在与无权限要区分开，便于排障
      throw new AppError('NOT_FOUND', '角色不存在', { role_code: code }); // 404
    } // if 结束：角色存在性检查
    if (meta.builtin === 1) { // 条件分支：按判断结果选择后续处理路径
      // 内置角色的名称与描述以代码种子为唯一真源，禁止后台改写
      throw new AppError('FORBIDDEN', '内置角色不可修改', { role_code: code }); // 403
    } // if 结束：内置角色写保护
    const body = parse(roleUpdateSchema, req.body); // 校验至少提供一个可改字段
    const sets: string[] = ['updated_at = ?']; // SET 子句首项固定刷新更新时间
    const values: unknown[] = [clockOf(deps)]; // 与 SET 顺序对齐的占位值
    if (body.name !== undefined) { // 条件分支：按判断结果选择后续处理路径
      // 仅当显式提供名称时才写该列，未提供的字段保持原值
      sets.push('name_i18n = ?'); // 追加名称列
      values.push(JSON.stringify(body.name)); // 序列化多语言对象
    } // if 结束：名称更新分支
    if (body.description !== undefined) { // 条件分支：按判断结果选择后续处理路径
      // 描述同理，避免把未传字段误清空
      sets.push('description_i18n = ?'); // 追加描述列
      values.push(JSON.stringify(body.description)); // 序列化多语言对象
    } // if 结束：描述更新分支
    values.push(code); // 末尾补主键，对应 WHERE code = ?
    db.prepare(`UPDATE roles SET ${sets.join(', ')} WHERE code = ?`).run(...values); // 动态拼 SET 但列名全部来自代码常量，无注入风险
    res.json({ role: loadRoleView(db, code) }); // 回传更新后的完整角色
  }); // PATCH /admin/roles/:code 结束

  router.delete('/admin/roles/:code', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const code = pathParam(req, 'code'); // 取路径参数
    const meta = loadRoleMeta(db, code); // 存在性 + 内置标记
    if (!meta) { // 条件分支：按判断结果选择后续处理路径
      // 已删除或从未存在
      throw new AppError('NOT_FOUND', '角色不存在', { role_code: code }); // 404
    } // if 结束：角色存在性检查
    if (meta.builtin === 1) { // 条件分支：按判断结果选择后续处理路径
      // 内置角色是系统基线，删除会导致种子与库不一致
      throw new AppError('FORBIDDEN', '内置角色不可删除', { role_code: code }); // 403
    } // if 结束：内置角色删除保护
    const assignment = db // 常量 assignment：保存固定配置或一次性派生值
      .prepare(`SELECT COUNT(*) AS total FROM user_roles WHERE role_code = ?`) // 统计仍被引用的授权数
      .get(code) as { total: number }; // COUNT 一定返回一行
    if (assignment.total > 0) { // 条件分支：按判断结果选择后续处理路径
      // 有用户仍在用该角色时删除会静默剥夺权限，必须显式拒绝
      throw new AppError('CONFLICT', '角色仍被用户使用，不可删除', {
        role_code: code, // 回传冲突角色
        assignments: assignment.total, // 回传引用计数，便于前端提示先解绑
      }); // 409 结束
    } // if 结束：引用检查
    db.prepare(`DELETE FROM roles WHERE code = ?`).run(code); // role_permissions 由外键 ON DELETE CASCADE 级联清理
    res.json({ code, deleted: true }); // 明确告知删除成功
  }); // DELETE /admin/roles/:code 结束

  router.get('/admin/roles/:code/permissions', requirePermission('rbac:read'), (req, res) => { // 执行当前业务步骤
    const code = pathParam(req, 'code'); // 取路径参数
    if (!loadRoleMeta(db, code)) { // 条件分支：按判断结果选择后续处理路径
      // 角色不存在时返回 404 而不是空数组，避免前端误以为权限被清空
      throw new AppError('NOT_FOUND', '角色不存在', { role_code: code }); // 404
    } // if 结束：角色存在性检查
    res.json({ role_code: code, permissions: loadRoleView(db, code)!.permissions }); // 复用视图函数，保证口径与列表一致
  }); // GET /admin/roles/:code/permissions 结束

  router.put('/admin/roles/:code/permissions', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const code = pathParam(req, 'code'); // 取路径参数
    const body = parse(rolePermissionsSchema, req.body); // 校验入参为字符串数组
    const meta = loadRoleMeta(db, code); // 存在性 + 内置标记
    if (!meta) { // 条件分支：按判断结果选择后续处理路径
      // 角色不存在
      throw new AppError('NOT_FOUND', '角色不存在', { role_code: code }); // 404
    } // if 结束：角色存在性检查
    if (code === 'superadmin') { // 条件分支：按判断结果选择后续处理路径
      // 超管权限集合是最后的兜底通道，整体替换可能把管理员自己锁在门外
      throw new AppError('FORBIDDEN', '超级管理员权限不可被替换', { role_code: code }); // 403
    } // if 结束：超管权限保护（operator / viewer 等内置角色允许按需调整）
    const permissionCodes = [...new Set(body.permissions)]; // 去重
    const unknown = unknownPermissionCodes(db, permissionCodes); // 校验权限码存在性
    if (unknown.length > 0) { // 条件分支：按判断结果选择后续处理路径
      // 引用不存在的权限点属参数错误
      throw new AppError('VALIDATION_FAILED', '存在未知的权限标识', { unknown }); // 400
    } // if 结束：权限码合法性检查
    const now = clockOf(deps); // 统一时间源
    const replacePermissions = db.transaction(() => { // 常量 replacePermissions：保存固定配置或一次性派生值
      // 先清空再写入，保证「整体替换」语义且不残留旧权限
      db.prepare(`DELETE FROM role_permissions WHERE role_code = ?`).run(code); // 删除该角色全部映射
      const insertMapping = db.prepare( // 常量 insertMapping：保存固定配置或一次性派生值
        `INSERT OR IGNORE INTO role_permissions (role_code, permission_code, created_at) VALUES (?, ?, ?)`, // 已去重，OR IGNORE 仅兜底
      ); // prepare 结束
      for (const permissionCode of permissionCodes) { // 循环：逐项遍历集合并执行相同处理
        // 逐条写入新映射
        insertMapping.run(code, permissionCode, now); // 绑定角色码、权限码与时间
      } // for 结束：新映射写入完毕
    }); // 事务函数准备完成
    replacePermissions(); // 执行事务，失败自动回滚到替换前状态
    res.json({ role_code: code, permissions: permissionCodes }); // 回传最终生效的权限码
  }); // PUT /admin/roles/:code/permissions 结束

  // ── 用户：列表检索 + 角色授权 ───────────────────────────────────────────────

  router.get('/admin/users', requirePermission('user:read'), (req, res) => { // 执行当前业务步骤
    const query = parse(userListQuerySchema, req.query); // 校验并收敛 query 参数
    const keyword = query.q ?? ''; // 未提供时用空串占位，SQL 里据此短路
    const like = `%${keyword}%`; // LIKE 模糊匹配模式（SQLite 参数化绑定，注入无风险）
    const where: string[] = []; // 动态 WHERE 片段
    const whereParams: unknown[] = []; // 与片段对齐的绑定值
    if (keyword) { // 有关键字才挂身份 / 昵称 LIKE；空关键字等价于不过滤
      // users 表没有手机号/邮箱列，标识信息在 identities 表，故用 EXISTS 子查询覆盖按手机号/邮箱搜索
      where.push(`(u.id LIKE ? OR u.display_name LIKE ? OR EXISTS (
        SELECT 1 FROM identities i WHERE i.user_id = u.id AND i.identifier LIKE ?
      ))`); // 昵称 / 展示名 / 身份标识三选一命中
      whereParams.push(like, like, like); // 三个 LIKE 占位
    } // 关键字分支结束
    if (query.role) { // 角色码精确筛选，与关键字 AND 叠加；非法角色码命中空集不报错
      where.push('EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_code = ?)'); // 授权关系子查询
      whereParams.push(query.role); // 角色码绑定值
    } // 角色筛选分支结束
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''; // 无条件时全量
    const totalRow = db // 常量 totalRow：保存固定配置或一次性派生值
      .prepare(`SELECT COUNT(*) AS total FROM users u${whereSql}`) // 先取总数供前端分页
      .get(...whereParams) as { total: number }; // 绑定值与 WHERE 片段对齐
    const rows = db // 常量 rows：保存固定配置或一次性派生值
      .prepare( // 执行当前业务步骤
        `SELECT u.id, u.region, u.status, u.display_name, u.locale, u.timezone, u.created_at, u.updated_at
           FROM users u${whereSql}
          ORDER BY u.created_at DESC
          LIMIT ? OFFSET ?`, // 按注册时间倒序，新用户在前
      ) // 执行当前业务步骤
      .all(...whereParams, query.limit, query.offset) as UserListRow[]; // 绑定值后接分页参数
    const roleMap = new Map<string, string[]>(); // 用户 ID → 角色码数组
    if (rows.length > 0) { // 条件分支：按判断结果选择后续处理路径
      // 当前页有数据时才查授权表，避免空查询
      const placeholders = rows.map(() => '?').join(','); // 动态占位符数量与当页用户数一致
      const roleRows = db // 常量 roleRows：保存固定配置或一次性派生值
        .prepare(`SELECT user_id, role_code FROM user_roles WHERE user_id IN (${placeholders}) ORDER BY role_code`) // 一次取回整页授权，规避 N+1
        .all(...rows.map((row) => row.id)) as Array<{ user_id: string; role_code: string }>; // 绑定当页所有用户 ID
      for (const roleRow of roleRows) { // 循环：逐项遍历集合并执行相同处理
        // 逐条归集到对应用户
        const list = roleMap.get(roleRow.user_id) ?? []; // 不存在则初始化
        list.push(roleRow.role_code); // 追加角色码
        roleMap.set(roleRow.user_id, list); // 回写映射
      } // for 结束：整页授权归集完毕
    } // if 结束：授权批量查询
    res.json({ // 执行当前业务步骤
      users: rows.map((row) => ({ ...row, roles: roleMap.get(row.id) ?? [] })), // 展开行数据并附加角色
      total: totalRow.total, // 满足关键字的全量条数
      limit: query.limit, // 回显生效的分页大小
      offset: query.offset, // 回显生效的偏移量
    }); // 响应体结束
  }); // GET /admin/users 结束

  router.get('/admin/users/:userId/roles', requirePermission('rbac:read'), (req, res) => { // 执行当前业务步骤
    const userId = pathParam(req, 'userId'); // 取路径参数
    if (!userExists(db, userId)) { // 条件分支：按判断结果选择后续处理路径
      // 用户不存在时返回 404，避免前端把「查无此人」当成「无任何角色」
      throw new AppError('NOT_FOUND', '用户不存在', { user_id: userId }); // 404
    } // if 结束：用户存在性检查
    const rows = db // 常量 rows：保存固定配置或一次性派生值
      .prepare( // 执行当前业务步骤
        `SELECT user_id, role_code, granted_by, created_at FROM user_roles WHERE user_id = ? ORDER BY role_code`, // 排序保证输出稳定
      ) // 执行当前业务步骤
      .all(userId) as UserRoleRow[]; // 单用户授权量很小
    res.json({ user_id: userId, roles: rows }); // 附带 granted_by / created_at 供审计
  }); // GET /admin/users/:userId/roles 结束

  router.post('/admin/users/:userId/roles', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const userId = pathParam(req, 'userId'); // 取路径参数
    const body = parse(userRoleGrantSchema, req.body); // 校验 role_code 形态
    if (!userExists(db, userId)) { // 条件分支：按判断结果选择后续处理路径
      // 用户不存在时不允许写入悬空授权
      throw new AppError('NOT_FOUND', '用户不存在', { user_id: userId }); // 404
    } // if 结束：用户存在性检查
    if (!loadRoleMeta(db, body.role_code)) { // 条件分支：按判断结果选择后续处理路径
      // 角色不存在时同样拒绝
      throw new AppError('NOT_FOUND', '角色不存在', { role_code: body.role_code }); // 404
    } // if 结束：角色存在性检查
    const grantedBy = req.user?.id ?? 'bootstrap'; // 引导通道没有真实用户，用固定标记留痕
    const result = audited(db, auditActor(req), { action: 'admin.user.role_grant', targetType: 'user', targetId: userId, detail: { role_code: body.role_code } }, () => db // 授权写入与审计同属一次敏感操作
      .prepare( // 执行当前业务步骤
        `INSERT OR IGNORE INTO user_roles (user_id, role_code, granted_by, created_at) VALUES (?, ?, ?, ?)`, // 重复授权不报错，天然幂等
      ) // 执行当前业务步骤
      .run(userId, body.role_code, grantedBy, clockOf(deps))); // 写入授权记录
    const created = result.changes > 0; // changes 为 0 表示该授权已存在
    res.status(created ? 201 : 200).json({ // 执行当前业务步骤
      user_id: userId, // 被授权用户
      role_code: body.role_code, // 授予的角色
      granted_by: grantedBy, // 操作人留痕
      created, // 区分首次授权与幂等回放，便于前端提示
    }); // 响应体结束
  }); // POST /admin/users/:userId/roles 结束

  router.delete('/admin/users/:userId/roles/:roleCode', requirePermission('rbac:write'), (req, res) => { // 执行当前业务步骤
    const userId = pathParam(req, 'userId'); // 取用户 ID
    const roleCode = pathParam(req, 'roleCode'); // 取角色码
    const result = audited(db, auditActor(req), { action: 'admin.user.role_revoke', targetType: 'user', targetId: userId, detail: { role_code: roleCode } }, () => { // 撤销授权与审计同属一次敏感操作
      const removed = db.prepare(`DELETE FROM user_roles WHERE user_id = ? AND role_code = ?`).run(userId, roleCode); // 精确删除单条授权
      if (removed.changes === 0) { // 未删除任何行说明授权不存在
        throw new AppError('NOT_FOUND', '未找到用户角色分配', {
          user_id: userId, // 回传用户 ID
          role_code: roleCode, // 回传角色码
        }); // 404 结束
      } // 存在性检查结束
      return removed; // 返回删除结果
    }); // 审计包装结束
    res.json({ user_id: userId, role_code: roleCode, deleted: true }); // 明确告知回收成功
  }); // DELETE /admin/users/:userId/roles/:roleCode 结束

  // ---------- 账号安全：后台手工建号 / 重置口令（仅超级管理员，注册关闭后的唯一入口） ----------

  /** 口令强度与自助注册保持一致：8-128 位且同时含字母与数字 */
  function assertPasswordStrength(password: string): void {
    if (password.length < 8 || password.length > 128 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) { // 条件判断：成立时进入该分支
      throw new AppError('VALIDATION_FAILED', '密码长度需为 8-128 位，且同时包含字母和数字', { field: 'password' });
    } // 强度不足即 400，不落任何写操作
  } // assertPasswordStrength 结束

  /** POST /admin/users — 超管手工建号：指定标识与初始口令，可同时分配角色 */
  router.post('/admin/users', requirePermission('rbac:write'), (req, res) => {
    const body = parse( // 请求体校验：区域 / 身份类型 / 标识 / 初始口令 / 展示名 / 角色
      z.object({
        region: z.enum(['cn', 'global']).default('cn'), // 账号所属区域
        provider: z.enum(['phone', 'email']).optional(), // 身份类型，缺省按区域推断
        identifier: z.string().trim().min(3).max(160), // 手机号或邮箱
        password: z.string().min(1).max(128), // 初始口令，强度由下方统一校验
        display_name: z.string().trim().max(64).optional(), // 展示名，可空
        role_codes: z.array(z.string().trim().min(1).max(64)).max(20).optional(), // 可分配角色
      }),
      req.body,
    );
    const provider = body.provider ?? (body.region === 'cn' ? 'phone' : 'email'); // 与自助注册同一推断规则
    const identity = normalizeIdentity(body.region, provider, body.identifier); // 归一并校验号码 / 邮箱格式
    assertPasswordStrength(body.password); // 口令强度不达标直接 400
    const taken = db.prepare('SELECT user_id FROM identities WHERE region = ? AND provider = ? AND identifier = ?').get(body.region, identity.provider, identity.identifier) as { user_id: string } | undefined; // 同区域同类型标识唯一
    if (taken) throw new AppError('AUTH_IDENTITY_EXISTS', '该账号已注册', { field: 'identifier' }); // 冲突按业务码返回，避免 500
    const roleCodes = [...new Set(body.role_codes ?? [])]; // 去重，保持调用方顺序
    const missing = roleCodes.filter((code) => !db.prepare('SELECT 1 FROM roles WHERE code = ?').get(code)); // 角色必须存在
    if (missing.length > 0) throw new AppError('NOT_FOUND', '角色不存在', { role_codes: missing }); // 未知角色整体拒绝
    const now = clockOf(deps); // 统一时钟
    const grantedBy = req.user?.id ?? 'admin-bootstrap'; // 审计：登录超管记 user id，引导令牌记固定标记
    const actor = auditActor(req); // 操作人快照：只取 id / 区域 / 来源 IP
    const created = db.transaction(() => { // 建号 + 身份 + 口令 + 角色必须同事务
      const user = createUser(db, { region: body.region, display_name: (body.display_name ?? '').trim(), now }); // 走唯一建号入口
      db.prepare('INSERT INTO identities (id, user_id, region, provider, identifier, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(uuidv7(), user.id, body.region, identity.provider, identity.identifier, now); // 绑定登录身份
      db.prepare("INSERT INTO credentials (id, user_id, kind, secret_hash, created_at) VALUES (?, ?, 'password', ?, ?)").run(uuidv7(), user.id, hashPassword(body.password), now); // 初始口令
      const grant = db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_code, granted_by, created_at) VALUES (?, ?, ?, ?)'); // 角色授权幂等
      for (const code of roleCodes) grant.run(user.id, code, grantedBy, now); // 可一次分配多个角色
      return user; // 返回新建用户行
    })();
    writeAudit(db, actor, { action: 'admin.user.create', targetType: 'user', targetId: created.id, detail: { region: body.region, provider: identity.provider, role_codes: roleCodes } }); // 建号留痕：不落标识、口令等敏感值
    res.status(201).json({ // 201：新账号已可登录
      user: { id: created.id, member_no: created.member_no, region: created.region, display_name: created.display_name, status: created.status }, // 最小用户视图
      roles: roleCodes, // 回显分配结果
    });
  }); // POST /admin/users 结束

  /** POST /admin/users/:userId/password — 超管重置指定账号口令；重置即吊销该账号全部会话 */
  router.post('/admin/users/:userId/password', requirePermission('rbac:write'), (req, res) => {
    const userId = pathParam(req, 'userId'); // 路径参数收敛为字符串
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) { // 账号必须存在
      throw new AppError('NOT_FOUND', '用户不存在', { user_id: userId }); // 404 而非静默成功
    } // 存在性检查结束
    const body = parse(z.object({ password: z.string().min(1).max(128) }), req.body); // 新口令
    assertPasswordStrength(body.password); // 强度校验
    const now = clockOf(deps); // 统一时钟
    const revoked = audited(db, auditActor(req), { action: 'admin.user.reset_password', targetType: 'user', targetId: userId }, () => db.transaction(() => { // 改口令 + 吊销会话同事务，避免改完还能用旧会话；成功 / 失败都留痕
      const hash = hashPassword(body.password); // 慢哈希
      const updated = db.prepare("UPDATE credentials SET secret_hash = ?, created_at = ? WHERE user_id = ? AND kind = 'password'").run(hash, now, userId); // 已有口令行则覆盖
      if (updated.changes === 0) { // 账号此前只有验证码 / OAuth 身份
        db.prepare("INSERT INTO credentials (id, user_id, kind, secret_hash, created_at) VALUES (?, ?, 'password', ?, ?)").run(uuidv7(), userId, hash, now); // 补一条口令凭据
      } // 分支结束
      return db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId).changes; // 强制重新登录
    })()); // 审计只记动作与对象，不落口令明文 / 哈希
    res.json({ user_id: userId, password_updated: true, sessions_revoked: revoked }); // 回显吊销数量便于审计
  }); // POST /admin/users/:userId/password 结束

  // ---------- 商业化三期：批量改价（模块 / 商城商品，三模式 + 快照回滚 + 审计留痕） ----------

  /** POST /admin/commerce/price-batches — 提交一批调价；同幂等键重复提交回放既有批次 */
  router.post('/admin/commerce/price-batches', requirePermission('commerce:write'), (req, res) => {
    const body = parse( // 请求体校验：目标类型 / 模式 / 方向 / 参数 / 筛选条件 / 幂等键
      z.object({ // 执行当前业务步骤
        target_type: z.literal('shop_product'), // 调价目标：仅独立商城商品
        mode: z.enum(['fixed', 'percent', 'amount']), // 固定价 / 百分比 / 固定金额
        direction: z.enum(['set', 'increase', 'decrease']).optional(), // fixed 缺省 set；增减模式必填
        value: z.number().int().min(0), // 模式参数：新价 / 百分点 / 金额（分），非负整数
        filter: z.object({ // 筛选条件快照，全部可选
          codes: z.array(z.string().min(1).max(64)).max(500).optional(), // 显式编码清单
          include_inactive: z.boolean().optional(), // 是否纳入下架目标；缺省只改在售
        }).optional(), // 代码块结束
        idempotency_key: z.string().min(1).max(120), // 批次幂等键（操作人作用域内唯一）
      }), // 代码块结束
      req.body, // 执行当前业务步骤
    ); // 执行当前业务步骤
    const now = clockOf(deps); // 统一时间基准
    const batch = runPriceBatch(db, { // 调用服务层：事务内快照 / 计算 / 写入 / 留痕
      targetType: body.target_type, // 目标类型
      mode: body.mode, // 调价模式
      direction: body.direction ?? 'set', // 方向缺省固定
      value: body.value, // 模式参数
      filter: body.filter ?? {}, // 筛选条件
      idempotencyKey: body.idempotency_key, // 幂等键
      actorId: req.user?.id ?? 'bootstrap', // 操作人；引导通道无 req.user 落 bootstrap 标记
    }, now); // 代码块结束
    res.status(201).json({ batch }); // 返回批次视图（含逐条快照）
  }); // POST /admin/commerce/price-batches 结束

  /** GET /admin/commerce/price-batches — 最近批次列表（倒序） */
  router.get('/admin/commerce/price-batches', requirePermission('commerce:write'), (_req, res) => {
    res.json({ batches: listBatches(db, 50) }); // 最近 50 批，明细随批次视图一并带出
  }); // GET 列表结束

  /** GET /admin/commerce/price-batches/:id — 批次详情（改前 / 改后快照） */
  router.get('/admin/commerce/price-batches/:id', requirePermission('commerce:write'), (req, res) => {
    const id = pathParam(req, 'id'); // 批次主键
    const batch = getBatch(db, id); // 查批次
    if (!batch) throw new AppError('NOT_FOUND', '未找到价格批次', { batch_id: id }); // 不存在 404
    res.json({ batch }); // 返回批次视图
  }); // GET 详情结束

  /** POST /admin/commerce/price-batches/:id/rollback — 按快照回滚一批调价（同事务） */
  router.post('/admin/commerce/price-batches/:id/rollback', requirePermission('commerce:write'), (req, res) => {
    const id = pathParam(req, 'id'); // 批次主键
    res.json({ batch: rollbackBatch(db, id, clockOf(deps)) }); // 回滚后回读最新视图
  }); // POST 回滚结束

  // ---------- 审计查询：后台可查建号 / 重置口令 / 角色变更 / 提现审核 / 改价 / 套餐与卡密操作 ----------

  /** 审计查询入参：全部可选；from/to 为 ISO-8601 闭区间，limit/offset 控制分页 */
  const auditQuerySchema = z.object({
    action: z.string().trim().min(1).max(80).optional(), // 动作码精确匹配
    target_type: z.string().trim().min(1).max(40).optional(), // 对象类型
    target_id: z.string().trim().min(1).max(120).optional(), // 对象主键 / 业务编码
    actor_id: z.string().trim().min(1).max(120).optional(), // 操作人
    result: z.enum(['success', 'failure']).optional(), // 结果
    from: z.string().trim().min(1).max(40).optional(), // 起始时间（含），ISO-8601
    to: z.string().trim().min(1).max(40).optional(), // 截止时间（含），ISO-8601
    limit: z.coerce.number().int().min(1).max(200).optional().default(50), // 单页条数
    offset: z.coerce.number().int().min(0).max(1_000_000).optional().default(0), // 偏移量
  }); // auditQuerySchema 结束

  /** 审计导出单批封顶行数：导出不套分页，超限在响应头标注截断 */
  const AUDIT_EXPORT_CAP = 5000; // 封顶常量

  /** 解析 ISO-8601 时间串；非法返回 NaN，由调用方判 400 */
  function parseAuditIso(value: string | undefined): number | null { // 时间解析辅助
    if (!value) return null; // 未提供返回 null
    const ms = Date.parse(value); // 统一按 UTC 解析
    return Number.isNaN(ms) ? NaN : ms; // 非法日期显式返回 NaN
  } // parseAuditIso 结束

  /** 校验 from/to：格式非法 400，from>to 400；只传一端合法 */
  function validateAuditRange(query: z.infer<typeof auditQuerySchema>): void { // 区间校验
    const fromMs = parseAuditIso(query.from); // 起始毫秒
    if (query.from && Number.isNaN(fromMs)) { // 起始格式非法
      throw new AppError('VALIDATION_FAILED', 'from 时间格式非法，需 ISO-8601', { field: 'from' }); // 400
    } // 起始校验结束
    const toMs = parseAuditIso(query.to); // 截止毫秒
    if (query.to && Number.isNaN(toMs)) { // 截止格式非法
      throw new AppError('VALIDATION_FAILED', 'to 时间格式非法，需 ISO-8601', { field: 'to' }); // 400
    } // 截止校验结束
    if (query.from && query.to && (fromMs ?? 0) > (toMs ?? 0)) { // 区间倒置
      throw new AppError('VALIDATION_FAILED', 'from 不能晚于 to', { fields: ['from', 'to'] }); // 400
    } // 区间校验结束
  } // validateAuditRange 结束

  /** 组装审计流水共享 WHERE：列表与导出复用同一套条件（AND 叠加） */
  function auditWhere(query: z.infer<typeof auditQuerySchema>): { clause: string; params: unknown[] } { // 条件构建
    const where: string[] = []; // WHERE 片段
    const params: unknown[] = []; // 绑定值
    if (query.action) { where.push('action = ?'); params.push(query.action); } // 动作精确匹配
    if (query.actor_id) { where.push('user_id = ?'); params.push(query.actor_id); } // 操作人精确匹配
    if (query.result) { where.push('result = ?'); params.push(query.result); } // 结果筛选
    if (query.target_type && query.target_id) { where.push('target = ?'); params.push(`${query.target_type}:${query.target_id}`); } // 类型 + 主键精确匹配
    if (query.target_type && !query.target_id) { where.push('target LIKE ?'); params.push(`${query.target_type}:%`); } // 只给类型时按前缀匹配
    if (query.from) { where.push('created_at >= ?'); params.push(query.from); } // 起始闭区间
    if (query.to) { where.push('created_at <= ?'); params.push(query.to); } // 截止闭区间
    return { clause: where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '', params }; // 无筛选则全量
  } // auditWhere 结束

  /** 审计行 → 对外视图：payload 容错解析，_ip 提列后从明细剔除（脱敏口径与列表一致） */
  function auditLogView(row: AuditLogRow) { // 视图映射
    const detail = jsonParse<Record<string, unknown>>(row.payload) ?? {}; // payload 容错解析
    const ip = typeof detail._ip === 'string' ? detail._ip : null; // 来源 IP 单独提列
    delete detail._ip; // 明细里不再重复
    const target = row.target ?? ''; // 旧数据可能没有 target，统一按空串处理
    const split = target.indexOf(':'); // target 格式 `类型:主键`
    return { // 视图对象结束
      id: row.id, // 审计主键
      actor_id: row.user_id, // 操作人
      region: row.region, // 区域
      action: row.action, // 动作码
      target_type: split >= 0 ? target.slice(0, split) : target, // 对象类型
      target_id: split >= 0 ? target.slice(split + 1) : null, // 对象主键
      result: row.result, // 结果
      detail, // 已脱敏明细
      ip, // 来源 IP
      request_id: row.request_id, // 请求链路 ID
      created_at: row.created_at, // 时间
    }; // 视图对象结束
  } // auditLogView 结束

  /** GET /admin/audit-logs — 审计流水（倒序），按动作 / 对象 / 操作人 / 结果 / 时间区间筛选 */
  router.get('/admin/audit-logs', requirePermission('rbac:read'), (req, res) => {
    const query = parse(auditQuerySchema, req.query); // 查询串校验：非法类型直接 400
    validateAuditRange(query); // 时间区间格式与倒置校验
    const { clause, params } = auditWhere(query); // 共享 WHERE 与绑定值
    const total = (db.prepare(`SELECT COUNT(1) AS n FROM audit_logs${clause}`).get(...params) as { n: number }).n; // 总数
    const rows = db.prepare(`SELECT * FROM audit_logs${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, query.limit, query.offset) as AuditLogRow[]; // 倒序分页
    res.json({ // 响应结束
      total, // 命中总数
      limit: query.limit, // 回显分页参数
      offset: query.offset, // 回显分页参数
      items: rows.map(auditLogView), // 逐行转视图
    }); // 响应结束
  }); // GET 审计流水结束

  /**
   * GET /admin/audit-logs/export — 同条件只读导出，不新增导出存储表。
   * `?format=json`（默认）下发全量命中行；`?format=csv` 下发转义后的 CSV 文本。
   * 单批封顶 AUDIT_EXPORT_CAP 行，超限在响应头标注截断（X-Truncated / X-Total / X-Returned）。
   */
  router.get('/admin/audit-logs/export', requirePermission('rbac:read'), (req, res) => {
    const query = parse(auditQuerySchema, req.query); // 查询串校验
    validateAuditRange(query); // 时间区间校验
    const format = String(req.query.format ?? 'json'); // 导出格式，默认 json
    if (format !== 'json' && format !== 'csv') { // 仅支持两种序列化形态
      throw new AppError('VALIDATION_FAILED', 'format 仅支持 json | csv', { field: 'format' }); // 400
    } // 格式校验结束
    const { clause, params } = auditWhere(query); // 与列表同一 WHERE
    const total = (db.prepare(`SELECT COUNT(1) AS n FROM audit_logs${clause}`).get(...params) as { n: number }).n; // 同条件总数
    const rows = db.prepare(`SELECT * FROM audit_logs${clause} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params, AUDIT_EXPORT_CAP) as AuditLogRow[]; // 封顶取行
    const views = rows.map(auditLogView); // 复用列表脱敏视图
    const truncated = total > views.length; // 是否触及截断上限
    res.setHeader('X-Total', String(total)); // 命中总数（含未导出部分）
    res.setHeader('X-Returned', String(views.length)); // 本批实际返回行数
    if (truncated) res.setHeader('X-Truncated', '1'); // 截断标记：1 表示尚有未导出行
    if (format === 'csv') { // CSV 形态
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); // 文本表格编码
      const header = ['时间', '操作人', '动作', '对象类型', '对象主键', '结果', '摘要']; // 表头中文列名
      const lines = [header.map(csvEscape).join(',')]; // 表头行，逐列转义
      for (const view of views) { // 逐行序列化
        const summary = JSON.stringify(view.detail ?? {}); // 摘要取已脱敏明细 JSON
        lines.push([ // 一行七列
          view.created_at, // 时间
          view.actor_id ?? '', // 操作人
          view.action, // 动作
          view.target_type ?? '', // 对象类型
          view.target_id ?? '', // 对象主键
          view.result, // 结果
          summary, // 摘要
        ].map((cell) => csvEscape(String(cell))).join(',')); // 引号 / 换行 / 逗号统一转义
      } // 行循环结束
      res.send(lines.join('\r\n')); // CSV 文本，CRLF 换行
      return; // 结束 CSV 分支
    } // CSV 分支结束
    res.json({ items: views, total, truncated, limit: AUDIT_EXPORT_CAP }); // JSON 形态：明细 + 总数 + 截断标记
  }); // GET 审计导出结束

  return router; // 返回装配完成的管理面路由
} // createAdminRouter 结束
