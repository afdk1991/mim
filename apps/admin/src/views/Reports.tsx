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
const PAGE_SIZE = 20;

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
  // 状态筛选：默认待处理，all 为全量；分页偏移
  const [status, setStatus] = useState<'pending' | 'all'>('pending');
  const [offset, setOffset] = useState(0);

  // 队列：状态 / 分页变化时重新请求，回读真实 total
  const state = useAsync(
    () => (canRead ? listAdminReports(credential, { status, limit: PAGE_SIZE, offset }) : Promise.resolve({ items: [], total: 0, offset: 0, limit: PAGE_SIZE })),
    [credential, canRead, status, offset],
  );

  const rows = state.data?.items ?? []; // 当前页举报单
  const total = state.data?.total ?? 0; // 同条件总数

  return (
    <div className="page">
      <header className="page-head">
        <h1>举报队列</h1>
        <p className="page-desc">查看用户提交的内容举报与当前处置状态；本页只读，举报的采纳 / 驳回与内容处置动作不在本轮接线范围。</p>
      </header>

      {!canRead ? <div className="panel hint">当前身份缺少 commerce:write 权限，无法查看举报队列。</div> : null}

      <section className="panel">
        <div className="panel-head">
          <h3>举报单</h3>
          <span className="muted">共 {total} 条</span>
          <button type="button" className="btn ghost" onClick={state.reload}>刷新</button>
        </div>

        {/* 状态筛选：待处理默认，all 看全量；切换回到第一页 */}
        <div className="form inline">
          <label>状态
            <select value={status} onChange={(event) => { setStatus(event.target.value as 'pending' | 'all'); setOffset(0); }}>
              <option value="pending">待处理</option>
              <option value="all">全部</option>
            </select>
          </label>
        </div>

        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null}
        {state.error ? <AdminErrorBar message={describeError(state.error)} onRetry={state.reload} /> : null}
        {!state.loading && !state.error && rows.length === 0 ? (
          <AdminEmptyState kind="data" title="暂无举报单" hint="用户举报内容后，待处理记录会出现在这里。" />
        ) : null}

        {rows.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>举报单</th>
                  <th>被举报对象</th>
                  <th>理由</th>
                  <th>状态</th>
                  <th>提交时间</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.id.slice(0, 12)}</code>
                      <div className="muted">举报人 {row.reporter_id}</div>
                    </td>
                    <td>
                      {row.target_type}
                      <div className="muted"><code>{row.target_id}</code></div>
                    </td>
                    <td>
                      {row.reason || '—'}
                      {row.detail ? <div className="muted">{row.detail}</div> : null}
                      {row.admin_note ? <div className="muted">备注：{row.admin_note}</div> : null}
                    </td>
                    <td><span className="badge draft">{STATUS_LABEL[row.status] ?? row.status}</span></td>
                    <td className="muted">{row.created_at.slice(0, 16)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {/* 分页条：上一页 / 当前区间 / 下一页 */}
        <div className="pager">
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span>
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>
      </section>
    </div>
  );
} // Reports 结束
