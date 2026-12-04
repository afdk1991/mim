// 管理端运营域 API：批量改价 / 邀请码 / 实名 / 内容 / 工具 / 社区
// 由 api.ts 统一 re-export，视图仍从 '../api' 导入，保持调用面不变
import type { Credential } from './api'; // 凭证类型
import { request } from './api'; // 统一请求层（含凭证注入与错误信封解析）

// ── 批量改价（商业化三期）────────────────────────────────────────────────

/** 调价目标：独立商城商品 */
export type PriceBatchTarget = 'shop_product'; // 业务步骤
/** 调价模式：固定价 / 百分比 / 固定金额 */
export type PriceBatchMode = 'fixed' | 'percent' | 'amount'; // 业务步骤
/** 调价方向：固定 / 上调 / 下调 */
export type PriceBatchDirection = 'set' | 'increase' | 'decrease'; // 业务步骤

/** 批量改价筛选条件：全部可选，后端按在售集合取交集 */
export interface PriceBatchFilter { // 业务步骤
  // 显式目标编码清单
  codes?: string[];
  // 是否纳入下架 / 归档目标
  include_inactive?: boolean;
} // 业务步骤

/** 批次明细：逐目标改前 / 改后快照 */
export interface PriceBatchItem { // 业务步骤
  // 目标类型
  target_type: PriceBatchTarget;
  // 目标主键
  target_id: string;
  // 对外编码
  target_code: string | null;
  // 币种
  currency: string | null;
  // 改前价格（分）
  before_amount_minor: number | null;
  // 改后价格（分）
  after_amount_minor: number | null;
  // 是否跳过
  skipped: boolean;
  // 跳过原因
  reason: string | null;
} // 业务步骤

/** 批次视图：含汇总计数与逐条快照 */
export interface PriceBatchView { // 业务步骤
  // 批次主键
  id: string;
  // 幂等键
  idempotency_key: string;
  // 目标类型
  target_type: PriceBatchTarget;
  // 调价模式
  mode: PriceBatchMode;
  // 调价方向
  direction: PriceBatchDirection;
  // 模式参数
  value: number;
  // 筛选条件快照
  filter: PriceBatchFilter;
  // 命中数
  total: number;
  // 实际改动数
  changed: number;
  // 跳过数
  skipped: number;
  // 创建时间
  created_at: string;
  // 回滚时间
  rolled_back_at: string | null;
  // 明细
  items: PriceBatchItem[];
} // 业务步骤

/** 提交一批调价：固定价方向固定 set，增减模式必须带方向 */
export async function createPriceBatch(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  payload: { // 对象字段 payload：记录一项配置或数据
    target_type: PriceBatchTarget; // 对象字段 target_type：记录一项配置或数据
    mode: PriceBatchMode; // 对象字段 mode：记录一项配置或数据
    direction?: PriceBatchDirection; // 执行当前业务步骤
    value: number; // 对象字段 value：记录一项配置或数据
    filter?: PriceBatchFilter; // 执行当前业务步骤
    idempotency_key: string; // 对象字段 idempotency_key：记录一项配置或数据
  }, // 代码块结束
): Promise<PriceBatchView> { // 执行当前业务步骤
  // POST 管理端批次端点，响应包裹 { batch }
  const data = await request<{ batch: PriceBatchView }>('/admin/commerce/price-batches', {
    method: 'POST', // 对象字段 method：记录一项配置或数据
    body: payload, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
  // 解包批次
  return data.batch; // 业务步骤
} // createPriceBatch 结束

/** 最近 50 批调价记录（倒序） */
export async function listPriceBatches(credential: Credential): Promise<PriceBatchView[]> {
  // 响应包裹 { batches }
  const data = await request<{ batches: PriceBatchView[] }>('/admin/commerce/price-batches', { credential });
  // 返回数组
  return data.batches; // 业务步骤
} // listPriceBatches 结束

/** 按快照回滚一批调价 */
export async function rollbackPriceBatch(credential: Credential, batchId: string): Promise<PriceBatchView> {
  // 路径编码 + POST 回滚，响应包裹 { batch }
  const data = await request<{ batch: PriceBatchView }>(
    `/admin/commerce/price-batches/${encodeURIComponent(batchId)}/rollback`, // 执行当前业务步骤
    { method: 'POST', body: {}, credential }, // 执行当前业务步骤
  ); // 执行当前业务步骤
  // 解包回滚后的批次
  return data.batch; // 业务步骤
} // rollbackPriceBatch 结束

// ── 邀请码管理 ────────────────────────────────────────────────────────────

/** 邀请码行 */
export interface InviteRow { // 业务步骤
  // 主键
  id: string;
  // 邀请码
  code: string;
  // 创建人
  created_by: string | null;
  // 可用次数
  max_uses: number;
  // 已用次数
  used_count: number;
  // 过期时间
  expires_at: string | null;
  // 绑定标识
  bound_identifier: string | null;
  // 状态 active / disabled / exhausted
  status: string;
  // 备注
  note: string | null;
  // 创建时间
  created_at: string;
  // 最近核销时间
  last_used_at: string | null;
} // 业务步骤

/** 邀请码汇总统计 */
export interface InviteStats { // 业务步骤
  // 码总量
  total: number;
  // 活跃码
  active: number;
  // 核销次数
  redemptions: number;
} // 业务步骤

/** 邀请码核销记录 */
export interface InviteRedemption { // 业务步骤
  // 记录主键
  id: string;
  // 邀请码主键
  invitation_id: string;
  // 邀请码
  code: string;
  // 注册用户
  user_id: string;
  // 注册标识
  identifier: string | null;
  // 核销时间
  created_at: string;
} // 业务步骤

/** 生成邀请码：count 支持 1–100 批量 */
export async function createInvites(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  payload: { count?: number; max_uses?: number; expires_in_days?: number; bound_identifier?: string; note?: string }, // 对象字段 payload：记录一项配置或数据
): Promise<Array<{ code: string; max_uses: number; expires_at: string | null }>> { // 执行当前业务步骤
  // POST 生成端点，响应 { count, invites }
  const data = await request<{ count: number; invites: Array<{ code: string; max_uses: number; expires_at: string | null }> }>(
    '/admin/invites', // 执行当前业务步骤
    { method: 'POST', body: payload, credential }, // 执行当前业务步骤
  ); // 执行当前业务步骤
  // 返回本次生成清单
  return data.invites; // 业务步骤
} // createInvites 结束

/** 邀请码列表查询条件：status 可选过滤，limit/offset 分页 */
export interface InviteListQuery {
  // 状态 active / disabled / exhausted，缺省全部
  status?: string;
  // 每页条数
  limit?: number;
  // 偏移量
  offset?: number;
} // InviteListQuery 结束

/** 邀请码分页结果：stats 为全量口径汇总，total 为同条件总数 */
export interface InviteListPage {
  // 当前页邀请码
  invites: InviteRow[];
  // 全量汇总统计
  stats: InviteStats;
  // 同条件总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // InviteListPage 结束

/** 邀请码列表 + 统计：status/limit/offset 走服务端，回读真实 total */
export function listInvites(credential: Credential, query: InviteListQuery = {}): Promise<InviteListPage> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status); // 条件判断：成立时进入该分支
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  // GET 管理端列表
  return request<InviteListPage>(`/admin/invites${suffix}`, { credential });
} // listInvites 结束

/** 核销记录分页结果 */
export interface InviteRedemptionPage {
  // 当前页记录
  redemptions: InviteRedemption[];
  // 同条件总数
  total: number;
  // 每页条数
  limit: number;
  // 偏移量
  offset: number;
} // InviteRedemptionPage 结束

/** 核销记录：可按码过滤 + 分页，回读真实 total */
export async function listInviteRedemptions(
  credential: Credential,
  query: { code?: string; limit?: number; offset?: number } = {},
): Promise<InviteRedemptionPage> {
  const params = new URLSearchParams();
  if (query.code) params.set('code', query.code); // 条件判断：成立时进入该分支
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  // 响应包裹 { redemptions, total, limit, offset }
  return request<InviteRedemptionPage>(`/admin/invites/redemptions${suffix}`, { credential });
} // listInviteRedemptions 结束

/** 禁用邀请码：幂等 */
export function disableInvite(credential: Credential, code: string): Promise<{ ok: boolean; code: string }> {
  // PATCH 指定码
  return request<{ ok: boolean; code: string }>(`/admin/invites/${encodeURIComponent(code)}/disable`, {
    method: 'PATCH', // 对象字段 method：记录一项配置或数据
    body: {}, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
} // disableInvite 结束

// ── 实名审核 ──────────────────────────────────────────────────────────────

/** 实名脱敏视图：不含证件明文 */
export interface RealnameView { // 业务步骤
  // 记录主键
  id: string;
  // 审核状态 pending / approved / rejected
  status: string;
  // 审核通道
  provider: string;
  // 证件类型
  id_type: string;
  // 脱敏姓名
  name_masked: string;
  // 证件后四位
  id_last4: string;
  // 驳回原因
  reject_reason: string | null;
  // 审核时间
  reviewed_at: string | null;
  // 提交时间
  created_at: string;
} // 业务步骤

/** 待审队列条目：在脱敏视图上补归属用户 */
export interface RealnameQueueItem extends RealnameView { // 业务步骤
  // 归属用户
  user_id: string;
} // 业务步骤

/** 实名队列入参：status 可选过滤，limit/offset 分页 */
export interface RealnameQueueQuery {
  // 审核状态 pending / approved / rejected，缺省全部
  status?: string;
  // 每页条数
  limit?: number;
  // 偏移量
  offset?: number;
} // RealnameQueueQuery 结束

/** 实名队列分页结果：脱敏口径不变 */
export interface RealnameQueuePage {
  // 当前页队列条目
  queue: RealnameQueueItem[];
  // 同条件总数
  total: number;
  // 偏移量
  offset: number;
  // 每页条数
  limit: number;
} // RealnameQueuePage 结束

/** 拉取实名审核队列：status/limit/offset 走服务端，回读真实 total */
export async function listRealnameQueue(credential: Credential, query: RealnameQueueQuery = {}): Promise<RealnameQueuePage> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status); // 条件判断：成立时进入该分支
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  // 响应包裹 { queue, total, offset, limit }
  return request<RealnameQueuePage>(`/admin/realname/queue${suffix}`, { credential });
} // listRealnameQueue 结束

/** 审核实名：通过 / 驳回，驳回原因必填 */
export function reviewRealname(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  recordId: string, // 对象字段 recordId：记录一项配置或数据
  payload: { decision: 'approve' | 'reject'; reason?: string }, // 对象字段 payload：记录一项配置或数据
): Promise<RealnameView> { // 执行当前业务步骤
  // POST 审核端点
  return request<RealnameView>(`/admin/realname/${encodeURIComponent(recordId)}/review`, {
    method: 'POST', // 对象字段 method：记录一项配置或数据
    body: payload, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
} // reviewRealname 结束

// ── 内容运营：公告 / 更新日志 / 推广计划 ──────────────────────────────────

/** 公告管理行（库内完整字段） */
export interface AdminAnnouncement { // 业务步骤
  id: string; // 对象字段 id：记录一项配置或数据
  title: string; // 对象字段 title：记录一项配置或数据
  body: string; // 对象字段 body：记录一项配置或数据
  level: string; // 对象字段 level：记录一项配置或数据
  status: string; // 对象字段 status：记录一项配置或数据
  starts_at: string | null; // 对象字段 starts_at：记录一项配置或数据
  ends_at: string | null; // 对象字段 ends_at：记录一项配置或数据
  pinned: number; // 对象字段 pinned：记录一项配置或数据
  author_id: string | null; // 对象字段 author_id：记录一项配置或数据
  created_at: string; // 对象字段 created_at：记录一项配置或数据
  updated_at: string; // 对象字段 updated_at：记录一项配置或数据
} // 业务步骤

/** 更新日志管理行：changes 为 JSON 字符串 */
export interface AdminChangelog { // 业务步骤
  id: string; // 对象字段 id：记录一项配置或数据
  version: string; // 对象字段 version：记录一项配置或数据
  title: string; // 对象字段 title：记录一项配置或数据
  body: string; // 对象字段 body：记录一项配置或数据
  changes: string; // 对象字段 changes：记录一项配置或数据
  published_at: string | null; // 对象字段 published_at：记录一项配置或数据
  status: string; // 对象字段 status：记录一项配置或数据
  created_at: string; // 对象字段 created_at：记录一项配置或数据
  updated_at: string; // 对象字段 updated_at：记录一项配置或数据
} // 业务步骤

/** 推广计划管理行：含点击 / 转化统计 */
export interface AdminPromotion { // 业务步骤
  id: string; // 对象字段 id：记录一项配置或数据
  name: string; // 对象字段 name：记录一项配置或数据
  summary: string; // 对象字段 summary：记录一项配置或数据
  target_url: string; // 对象字段 target_url：记录一项配置或数据
  code: string | null; // 对象字段 code：记录一项配置或数据
  starts_at: string | null; // 对象字段 starts_at：记录一项配置或数据
  ends_at: string | null; // 对象字段 ends_at：记录一项配置或数据
  status: string; // 对象字段 status：记录一项配置或数据
  budget_cents: number; // 对象字段 budget_cents：记录一项配置或数据
  click_count: number; // 对象字段 click_count：记录一项配置或数据
  conversion_count: number; // 对象字段 conversion_count：记录一项配置或数据
  created_at: string; // 对象字段 created_at：记录一项配置或数据
  updated_at: string; // 对象字段 updated_at：记录一项配置或数据
} // 业务步骤

/** 分页列表响应：items 为当前页，total 为过滤后总数（用于算页数） */
export interface PagedList<T> { // 业务步骤
  items: T[]; // 当前页数据
  total: number; // 过滤后总数
} // 业务步骤

/** 分页参数：两者都缺省时后端保持旧的全量行为 */
export interface PageParams { // 业务步骤
  limit?: number; // 每页条数
  offset?: number; // 起始偏移
} // 业务步骤

/** 拼分页查询串：只在显式传值时附加，避免改变旧调用 */
function pageQuery(page?: PageParams): string {
  const params = new URLSearchParams();
  if (page?.limit !== undefined) params.set('limit', String(page.limit)); // 条件判断：成立时进入该分支
  if (page?.offset) params.set('offset', String(page.offset)); // 条件判断：成立时进入该分支
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** 公告列表 */
export async function listAdminAnnouncements(credential: Credential, page?: PageParams): Promise<PagedList<AdminAnnouncement>> {
  // 响应包裹 { items, total }；旧服务缺 total 时按本页条数兜底
  const data = await request<{ items: AdminAnnouncement[]; total?: number }>(
    `/admin/content/announcements${pageQuery(page)}`,
    { credential },
  );
  return { items: data.items, total: data.total ?? data.items.length }; // 组装返回对象
} // listAdminAnnouncements 结束

/** 新建公告 */
export async function createAnnouncement(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  payload: { title: string; body?: string; level?: string; status?: string; pinned?: boolean; starts_at?: string | null; ends_at?: string | null }, // 对象字段 payload：记录一项配置或数据
): Promise<AdminAnnouncement> { // 执行当前业务步骤
  // POST 管理端公告，响应包裹 { item }
  const data = await request<{ item: AdminAnnouncement }>('/admin/content/announcements', { method: 'POST', body: payload, credential });
  // 返回新行
  return data.item; // 业务步骤
} // createAnnouncement 结束

/** 更新公告 */
export async function updateAnnouncement(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  id: string, // 对象字段 id：记录一项配置或数据
  payload: Partial<{ title: string; body: string; level: string; status: string; pinned: boolean; starts_at: string | null; ends_at: string | null }>, // 对象字段 payload：记录一项配置或数据
): Promise<AdminAnnouncement> { // 执行当前业务步骤
  // PATCH 指定公告
  const data = await request<{ item: AdminAnnouncement }>(`/admin/content/announcements/${encodeURIComponent(id)}`, {
    method: 'PATCH', // 对象字段 method：记录一项配置或数据
    body: payload, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
  // 返回更新行
  return data.item; // 业务步骤
} // updateAnnouncement 结束

/** 删除公告 */
export function deleteAnnouncement(credential: Credential, id: string): Promise<{ ok: boolean }> {
  // DELETE 指定公告
  return request<{ ok: boolean }>(`/admin/content/announcements/${encodeURIComponent(id)}`, { method: 'DELETE', credential });
} // deleteAnnouncement 结束

/** 更新日志列表 */
export async function listAdminChangelog(credential: Credential, page?: PageParams): Promise<PagedList<AdminChangelog>> {
  // 响应包裹 { items, total }；旧服务缺 total 时按本页条数兜底
  const data = await request<{ items: AdminChangelog[]; total?: number }>(
    `/admin/content/changelog${pageQuery(page)}`,
    { credential },
  );
  return { items: data.items, total: data.total ?? data.items.length }; // 组装返回对象
} // listAdminChangelog 结束

/** 新建更新日志：changes 传字符串数组，落库由后端 JSON 化 */
export async function createChangelog(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  payload: { version: string; title: string; body?: string; changes?: string[]; published_at?: string | null; status?: string }, // 对象字段 payload：记录一项配置或数据
): Promise<AdminChangelog> { // 执行当前业务步骤
  // POST 管理端更新日志
  const data = await request<{ item: AdminChangelog }>('/admin/content/changelog', { method: 'POST', body: payload, credential });
  // 返回新行
  return data.item; // 业务步骤
} // createChangelog 结束

/** 更新更新日志 */
export async function updateChangelog(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  id: string, // 对象字段 id：记录一项配置或数据
  payload: Partial<{ version: string; title: string; body: string; changes: string[]; published_at: string | null; status: string }>, // 对象字段 payload：记录一项配置或数据
): Promise<AdminChangelog> { // 执行当前业务步骤
  // PATCH 指定条目
  const data = await request<{ item: AdminChangelog }>(`/admin/content/changelog/${encodeURIComponent(id)}`, {
    method: 'PATCH', // 对象字段 method：记录一项配置或数据
    body: payload, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
  // 返回更新行
  return data.item; // 业务步骤
} // updateChangelog 结束

/** 删除更新日志 */
export function deleteChangelog(credential: Credential, id: string): Promise<{ ok: boolean }> {
  // DELETE 指定条目
  return request<{ ok: boolean }>(`/admin/content/changelog/${encodeURIComponent(id)}`, { method: 'DELETE', credential });
} // deleteChangelog 结束

/** 推广计划列表 */
export async function listAdminPromotions(credential: Credential, page?: PageParams): Promise<PagedList<AdminPromotion>> {
  // 响应包裹 { items, total }；旧服务缺 total 时按本页条数兜底
  const data = await request<{ items: AdminPromotion[]; total?: number }>(
    `/admin/content/promotions${pageQuery(page)}`,
    { credential },
  );
  return { items: data.items, total: data.total ?? data.items.length }; // 组装返回对象
} // listAdminPromotions 结束

/** 新建推广计划 */
export async function createPromotion(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  payload: { name: string; summary?: string; target_url?: string; code?: string | null; starts_at?: string | null; ends_at?: string | null; status?: string; budget_cents?: number }, // 对象字段 payload：记录一项配置或数据
): Promise<AdminPromotion> { // 执行当前业务步骤
  // POST 管理端推广计划
  const data = await request<{ item: AdminPromotion }>('/admin/content/promotions', { method: 'POST', body: payload, credential });
  // 返回新行
  return data.item; // 业务步骤
} // createPromotion 结束

/** 更新推广计划 */
export async function updatePromotion(
  credential: Credential, // 对象字段 credential：记录一项配置或数据
  id: string, // 对象字段 id：记录一项配置或数据
  payload: Partial<{ name: string; summary: string; target_url: string; code: string | null; starts_at: string | null; ends_at: string | null; status: string; budget_cents: number }>, // 对象字段 payload：记录一项配置或数据
): Promise<AdminPromotion> { // 执行当前业务步骤
  // PATCH 指定计划
  const data = await request<{ item: AdminPromotion }>(`/admin/content/promotions/${encodeURIComponent(id)}`, {
    method: 'PATCH', // 对象字段 method：记录一项配置或数据
    body: payload, // 对象字段 body：记录一项配置或数据
    credential, // 执行当前业务步骤
  }); // 代码块结束
  // 返回更新行
  return data.item; // 业务步骤
} // updatePromotion 结束

/** 删除推广计划 */
export function deletePromotion(credential: Credential, id: string): Promise<{ ok: boolean }> {
  // DELETE 指定计划
  return request<{ ok: boolean }>(`/admin/content/promotions/${encodeURIComponent(id)}`, { method: 'DELETE', credential });
} // deletePromotion 结束

// ── 社区运营：待审板块 / 论坛首页 / 审核开关 ────────────────────────────────

/** 待审板块行 */
export interface PendingBoard { // 业务步骤
  id: string; // 对象字段 id：记录一项配置或数据
  slug: string; // 对象字段 slug：记录一项配置或数据
  name: string; // 对象字段 name：记录一项配置或数据
  description: string; // 对象字段 description：记录一项配置或数据
  icon: string | null; // 对象字段 icon：记录一项配置或数据
  price_cents: number; // 对象字段 price_cents：记录一项配置或数据
  visibility: string; // 对象字段 visibility：记录一项配置或数据
  status: string; // 对象字段 status：记录一项配置或数据
  created_by: string | null; // 对象字段 created_by：记录一项配置或数据
  created_at: string; // 对象字段 created_at：记录一项配置或数据
  creator_name: string | null; // 对象字段 creator_name：记录一项配置或数据
} // 业务步骤

/** 待审板块队列 */
export async function listPendingBoards(credential: Credential): Promise<PendingBoard[]> {
  // 响应包裹 { boards }
  const data = await request<{ boards: PendingBoard[] }>('/community/boards/pending', { credential });
  // 返回数组
  return data.boards; // 业务步骤
} // listPendingBoards 结束

/** 审核通过板块 */
export function approveBoard(credential: Credential, slug: string): Promise<{ ok: boolean }> {
  // POST 通过端点
  return request<{ ok: boolean }>(`/community/boards/${encodeURIComponent(slug)}/approve`, { method: 'POST', body: {}, credential });
} // approveBoard 结束

/** 驳回板块：原因写入 review_note，可留空 */
export function rejectBoard(credential: Credential, slug: string, reason: string): Promise<{ ok: boolean }> {
  // POST 驳回端点，请求字段为 note
  return request<{ ok: boolean }>(`/community/boards/${encodeURIComponent(slug)}/reject`, { method: 'POST', body: { note: reason }, credential });
} // rejectBoard 结束

/** 读取论坛首页设置 */
export async function getCommunityHome(credential: Credential): Promise<'community' | 'portal'> {
  // 响应包裹 { home }
  const data = await request<{ home: 'community' | 'portal' }>('/community/home-setting', { credential });
  // 返回设置值
  return data.home; // 业务步骤
} // getCommunityHome 结束

/** 写入论坛首页设置 */
export function setCommunityHome(credential: Credential, home: 'community' | 'portal'): Promise<{ home: string }> {
  // PUT 设置端点
  return request<{ home: string }>('/community/home-setting', { method: 'PUT', body: { home }, credential });
} // setCommunityHome 结束

/** 读取建板块审核开关 */
export async function getCommunityReview(credential: Credential): Promise<boolean> {
  // 响应包裹 { review_enabled }
  const data = await request<{ review_enabled: boolean }>('/community/review-setting', { credential });
  // 返回开关
  return data.review_enabled; // 业务步骤
} // getCommunityReview 结束

/** 写入建板块审核开关：请求字段为 enabled */
export async function setCommunityReview(credential: Credential, required: boolean): Promise<boolean> {
  // PUT 开关端点
  const data = await request<{ review_enabled: boolean }>('/community/review-setting', { method: 'PUT', body: { enabled: required }, credential });
  // 返回后端归一后的开关
  return data.review_enabled; // 业务步骤
} // setCommunityReview 结束

/** 推荐指数权重：各因子权重 + 时间半衰期 */
export interface RecommendWeights { // 业务步骤
  views: number; // 对象字段 views：记录一项配置或数据
  replies: number; // 对象字段 replies：记录一项配置或数据
  favorites: number; // 对象字段 favorites：记录一项配置或数据
  rating: number; // 对象字段 rating：记录一项配置或数据
  halfLifeDays: number; // 对象字段 halfLifeDays：记录一项配置或数据
} // 业务步骤

/** 读取推荐指数权重与默认值 */
export function getRecommendWeights(credential: Credential): Promise<{ weights: RecommendWeights; defaults: RecommendWeights }> {
  // GET 公开读端点，带凭证也允许
  return request<{ weights: RecommendWeights; defaults: RecommendWeights }>('/community/recommend-weights', { credential });
} // getRecommendWeights 结束

/** 写入推荐指数权重：只传需要调整的因子 */
export async function setRecommendWeights(credential: Credential, weights: Partial<RecommendWeights>): Promise<RecommendWeights> {
  // PUT 权重端点
  const data = await request<{ weights: RecommendWeights }>('/community/recommend-weights', { method: 'PUT', body: weights, credential });
  // 返回合并后的权重
  return data.weights; // 业务步骤
} // setRecommendWeights 结束

/** 板块 Tab 配置项 */
export interface BoardTab { // 业务步骤
  key: string; // 对象字段 key：记录一项配置或数据
  label?: string; // 执行当前业务步骤
  visible?: boolean; // 执行当前业务步骤
  sort_order?: number; // 执行当前业务步骤
  sort_by?: string; // 执行当前业务步骤
} // 业务步骤

/** 读取指定板块的 Tab 配置 */
export async function getBoardTabs(credential: Credential, slug: string): Promise<BoardTab[]> {
  // 响应包裹 { tabs }
  const data = await request<{ tabs: BoardTab[] }>(`/community/boards/${encodeURIComponent(slug)}/tabs`, { credential });
  // 返回配置
  return data.tabs; // 业务步骤
} // getBoardTabs 结束

/** 保存指定板块的 Tab 配置：全量覆盖 */
export async function saveBoardTabs(credential: Credential, slug: string, tabs: BoardTab[]): Promise<BoardTab[]> {
  // PUT 全量配置
  const data = await request<{ tabs: BoardTab[] }>(`/community/boards/${encodeURIComponent(slug)}/tabs`, { method: 'PUT', body: { tabs }, credential });
  // 返回落库后的配置
  return data.tabs; // 业务步骤
} // saveBoardTabs 结束

// ── 页面搭建：首页 / 论坛区块的顺序、文案、可见性与入口跳转 ──────────────────

/** 管理端页面区块：比公开接口多 enabled，停用区块也要能读出来再编辑 */
export interface AdminPageBlock { // 区块行
  id: string; // 主键
  page: string; // 页面标识
  kind: string; // 区块类型
  sort_order: number; // 排序
  enabled: number; // 1 可见 / 0 停用
  config: Record<string, unknown>; // 已解析配置
  updated_at: string; // 更新时间
} // AdminPageBlock 结束

/** 读取页面全部区块（含停用） */
export async function listPageBlocks(credential: Credential, page: string): Promise<AdminPageBlock[]> {
  // 响应包裹 { page, blocks }
  const data = await request<{ page: string; blocks: AdminPageBlock[] }>(`/pages/${encodeURIComponent(page)}/manage`, { credential });
  // 返回区块清单
  return data.blocks; // 业务步骤
} // listPageBlocks 结束

/** 新建区块：sort_order 省略时后端按 99 兜底 */
export async function createPageBlock(
  credential: Credential, // 凭证
  page: string, // 页面标识
  payload: { kind: string; sort_order?: number; config?: Record<string, unknown> }, // 新区块
): Promise<string> {
  // 响应包裹 { ok, id }
  const data = await request<{ ok: boolean; id: string }>(`/pages/${encodeURIComponent(page)}/blocks`, { method: 'POST', body: payload, credential });
  // 返回新区块主键，便于前端立即进入编辑
  return data.id; // 业务步骤
} // createPageBlock 结束

/** 修改区块：配置 / 排序 / 启停三选一或组合 */
export async function updatePageBlock(
  credential: Credential, // 凭证
  page: string, // 页面标识
  id: string, // 区块主键
  payload: { config?: Record<string, unknown>; sort_order?: number; enabled?: boolean }, // 改动字段
): Promise<void> {
  // PUT 局部更新，后端逐字段落库
  await request(`/pages/${encodeURIComponent(page)}/blocks/${encodeURIComponent(id)}`, { method: 'PUT', body: payload, credential });
} // updatePageBlock 结束

/** 删除区块 */
export async function deletePageBlock(credential: Credential, page: string, id: string): Promise<void> {
  // DELETE 指定区块
  await request(`/pages/${encodeURIComponent(page)}/blocks/${encodeURIComponent(id)}`, { method: 'DELETE', credential });
} // deletePageBlock 结束

/** 批量排序：ids 的顺序即最终展示顺序 */
export async function reorderPageBlocks(credential: Credential, page: string, ids: string[]): Promise<void> {
  // PUT 全量顺序
  await request(`/pages/${encodeURIComponent(page)}/reorder`, { method: 'PUT', body: { ids }, credential });
} // reorderPageBlocks 结束

// ── 外观设置：主色 / 圆角 / 暗色开关（复用 site_settings 的 theme 键） ──────────

/** 外观总览响应：settings 为全部 site_settings 键值，pages 为启用区块统计 */
export interface AppearanceOverview {
  settings: Record<string, unknown>; // 设置键 → 已解析值
  pages: Array<{ page: string; blocks: number }>; // 各页面启用区块数
} // AppearanceOverview 结束

/** 读取外观总览：GET /appearance 与写接口同口径，要求 appearance:write（引导令牌或 Bearer 管理员均可） */
export function getAppearanceOverview(credential: Credential): Promise<AppearanceOverview> {
  // 原样返回 settings 与 pages，调用方按需取 theme
  return request<AppearanceOverview>('/appearance', { credential });
} // getAppearanceOverview 结束

/** 保存单个外观设置键：value 必须是 JSON 对象，后端只接受白名单键 */
export async function saveAppearanceSetting(
  credential: Credential, // 凭证
  key: string, // 设置键（theme / locales / site / home）
  value: Record<string, unknown>, // 完整对象，调用方负责合并保留未编辑字段
): Promise<void> {
  // PUT 幂等写入，成功返回 { ok, key }
  await request(`/appearance/settings`, { method: 'PUT', body: { key, value }, credential });
} // saveAppearanceSetting 结束

// ── 举报队列 / 申诉队列（只读后台队列） ──────────────────────────────────────

/** 举报单视图：与后端 /reports/admin 行字段逐一对齐 */
export interface AdminReportRow {
  // 举报主键
  id: string;
  // 举报人
  reporter_id: string;
  // 被举报对象类型
  target_type: string;
  // 被举报对象主键
  target_id: string;
  // 举报理由
  reason: string;
  // 补充说明
  detail: string;
  // 状态 pending / approved / rejected / dismissed
  status: string;
  // 后台处理备注
  admin_note: string | null;
  // 提交时间
  created_at: string;
} // AdminReportRow 结束

/** 举报队列分页结果 */
export interface AdminReportPage {
  // 当前页举报单
  items: AdminReportRow[];
  // 同条件总数
  total: number;
  // 偏移量
  offset: number;
  // 每页条数
  limit: number;
} // AdminReportPage 结束

/** 举报队列：status 缺省 pending，all 为全部；limit/offset 分页，回读真实 total */
export async function listAdminReports(
  credential: Credential,
  query: { status?: string; limit?: number; offset?: number } = {},
): Promise<AdminReportPage> {
  const params = new URLSearchParams();
  // 缺省由后端按 pending 处理；显式 all 表示全量
  if (query.status) params.set('status', query.status);
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  return request<AdminReportPage>(`/reports/admin${suffix}`, { credential });
} // listAdminReports 结束

/** 申诉单视图：与后端 /admin/appeals 行字段逐一对齐；不回私信正文 */
export interface AdminAppealRow {
  // 申诉主键
  id: string;
  // 申诉人
  user_id: string;
  // 申诉人昵称，可能为 null
  user_name: string | null;
  // 对象类型 thread / reply
  target_type: 'thread' | 'reply';
  // 对象主键
  target_id: string;
  // 申诉理由
  reason: string;
  // 状态 pending / accepted / rejected
  status: 'pending' | 'accepted' | 'rejected';
  // 处理人
  handled_by: string | null;
  // 处理说明
  handled_note: string | null;
  // 提交时间
  created_at: string;
  // 处理时间
  handled_at: string | null;
  // 归属帖子标题，reply 申诉可能为 null
  thread_title: string | null;
  // 被处置内容摘要，thread 申诉可能为 null
  post_excerpt: string | null;
} // AdminAppealRow 结束

/** 申诉队列分页结果 */
export interface AdminAppealPage {
  // 当前页申诉单
  items: AdminAppealRow[];
  // 同条件总数
  total: number;
  // 偏移量
  offset: number;
  // 每页条数
  limit: number;
} // AdminAppealPage 结束

/** 申诉队列：status 不传即全量（注意后端无 all 转义）；limit/offset 分页，回读真实 total */
export async function listAdminAppeals(
  credential: Credential,
  query: { status?: 'pending' | 'accepted' | 'rejected'; limit?: number; offset?: number } = {},
): Promise<AdminAppealPage> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status); // 条件判断：成立时进入该分支
  if (query.limit !== undefined) params.set('limit', String(query.limit)); // 条件判断：成立时进入该分支
  if (query.offset !== undefined) params.set('offset', String(query.offset)); // 条件判断：成立时进入该分支
  const suffix = params.toString().length > 0 ? `?${params.toString()}` : '';
  return request<AdminAppealPage>(`/admin/appeals${suffix}`, { credential });
} // listAdminAppeals 结束
