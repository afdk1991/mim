// 举报队列：后台只读复核被举报内容；审批 / 处置动作不在本轮接线范围（挂起项）
import { useState } from 'react'; // 状态筛选与分页
import type { Credential } from '../api'; // 凭证类型
import { describeError } from '../api'; // 统一错误文案
import { listAdminReports } from '../api-ops'; // 举报队列只读封装
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

/** 入参：凭证与实时权限码 */
interface Props {
  credential: Credential; // 当前会话凭证
  permissions: string[]; // 当前身份权限码
}

/** 每页条数：举报队列分页口径 */
const PAGE_SIZE = 20; // 与后端 limit 上限一致

/** 举报状态中文口径 */
const STATUS_LABEL: Record<string, string> = {
  pending: '待处理', // 待处理：等待后台复核
  approved: '已采纳', // 已采纳：举报成立
  rejected: '已驳回', // 已驳回：举报不成立
  dismissed: '已忽略', // 已忽略：不作处置
};

/** 举报队列只读视图 */
export function Reports({ credential, permissions }: Props) {
  // 读权限：与后端 requirePermission('commerce:write') 对齐
  const canRead = permissions.includes('commerce:write');
  // 状态筛选：默认待处理，all 为全量
  const [status, setStatus] = useState<'pending' | 'all'>('pending'); // 当前筛选项
  const [offset, setOffset] = useState(0); // 当前页偏移

  // 队列：状态 / 分页变化时重新请求，回读真实 total
  const state = useAsync(
    () => (canRead ? listAdminReports(credential, { status, limit: PAGE_SIZE, offset }) : Promise.resolve({ items: [], total: 0, offset: 0, limit: PAGE_SIZE })), // 无权限给空集，不发请求
    [credential, canRead, status, offset], // 依赖：凭证、权限、筛选、分页
  );

  const rows = state.data?.items ?? []; // 当前页举报单
  const total = state.data?.total ?? 0; // 同条件总数

  return ( // 渲染入口
    <div className="page">
      <header className="page-head"> {/* 页头：标题 + 只读说明 */}
        <h1>举报队列</h1> {/* 页面标题 */}
        <p className="page-desc">查看用户提交的内容举报与当前处置状态；本页只读，举报的采纳 / 驳回与内容处置动作不在本轮接线范围。</p> {/* 只读口径说明 */}
      </header>

      {!canRead ? <div className="panel hint">当前身份缺少 commerce:write 权限，无法查看举报队列。</div> : null} {/* 无权限时只给说明 */}

      <section className="panel"> {/* 主体面板 */}
        <div className="panel-head"> {/* 面板头：标题 / 总数 / 刷新 */}
          <h3>举报单</h3> {/* 面板标题 */}
          <span className="muted">共 {total} 条</span> {/* 同条件总数 */}
          <button type="button" className="btn ghost" onClick={state.reload}>刷新</button> {/* 手动重跑请求 */}
        </div>

        <div className="form inline"> {/* 状态筛选行 */}
          <label>状态 {/* 筛选标签 */}
            <select value={status} onChange={(event) => { setStatus(event.target.value as 'pending' | 'all'); setOffset(0); }}> {/* 变更即写状态并回第一页 */}
              <option value="pending">待处理</option> {/* 待处理 */}
              <option value="all">全部</option> {/* 全量 */}
            </select>
          </label>
        </div>

        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null} {/* 加载骨架 */}
        {state.error ? <AdminErrorBar message={describeError(state.error)} onRetry={state.reload} /> : null} {/* 错误条 + 重试 */}
        {!state.loading && !state.error && rows.length === 0 ? ( // 空态仅在既非加载又非错误时出现
          <AdminEmptyState kind="data" title="暂无举报单" hint="用户举报内容后，待处理记录会出现在这里。" />
        ) : null}

        {rows.length > 0 ? ( // 有数据才渲染表格，避免空表白框
          <div className="table-wrap"> {/* 横向滚动容器 */}
            <table className="table"> {/* 举报单表格 */}
              <thead>
                <tr>
                  <th>举报单</th> {/* 列：举报单 */}
                  <th>被举报对象</th> {/* 列：被举报对象 */}
                  <th>理由</th> {/* 列：理由 */}
                  <th>状态</th> {/* 列：状态 */}
                  <th>提交时间</th> {/* 列：提交时间 */}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => ( // 逐行渲染举报单
                  <tr key={row.id}>
                    <td>
                      <code>{row.id.slice(0, 12)}</code> {/* 单号只展示前 12 位 */}
                      <div className="muted">举报人 {row.reporter_id}</div> {/* 举报人 ID */}
                    </td>
                    <td>
                      {row.target_type} {/* 目标类型原文 */}
                      <div className="muted"><code>{row.target_id}</code></div> {/* 目标 ID 用等宽字体 */}
                    </td>
                    <td>
                      {row.reason || '—'} {/* 未填理由给破折号 */}
                      {row.detail ? <div className="muted">{row.detail}</div> : null} {/* 补充说明 */}
                      {row.admin_note ? <div className="muted">备注：{row.admin_note}</div> : null} {/* 后台备注 */}
                    </td>
                    <td><span className="badge draft">{STATUS_LABEL[row.status] ?? row.status}</span></td> {/* 状态徽章 */}
                    <td className="muted">{row.created_at.slice(0, 16)}</td> {/* 时间截到分钟 */}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        <div className="pager"> {/* 分页条 */}
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button> {/* 首页禁用，偏移不进负数 */}
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span> {/* 当前区间文案 */}
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button> {/* 末页禁用 */}
        </div>
      </section>
    </div>
  );
} // Reports 结束
