// 申诉队列：后台只读复核被处置内容的申诉；同意 / 驳回申诉动作不在本轮接线范围（挂起项）
import { useState } from 'react'; // 状态筛选与分页
import type { Credential } from '../api'; // 凭证类型
import { describeError } from '../api'; // 统一错误文案
import { listAdminAppeals } from '../api-ops'; // 申诉队列只读封装
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

/** 入参：凭证与实时权限码 */
interface Props {
  credential: Credential; // 当前会话凭证
  permissions: string[]; // 当前身份权限码
}

/** 每页条数：申诉队列分页口径 */
const PAGE_SIZE = 20;

/** 申诉状态中文口径：pending / accepted / rejected */
const STATUS_LABEL: Record<string, string> = {
  pending: '待处理', // 待处理：等待后台复核
  accepted: '已通过', // 已通过：申诉成立，恢复内容
  rejected: '已驳回', // 已驳回：维持原处置
};

/** 申诉队列只读视图 */
export function Appeals({ credential, permissions }: Props) {
  // 读权限：与后端 requirePermission('content:write') 对齐
  const canRead = permissions.includes('content:write');
  // 状态筛选：空串表示全量（后端无 all 转义，不传 status 即全量）；分页偏移
  const [status, setStatus] = useState<'' | 'pending' | 'accepted' | 'rejected'>('');
  const [offset, setOffset] = useState(0);

  // 队列：状态 / 分页变化时重新请求，回读真实 total
  const state = useAsync(
    () => (canRead ? listAdminAppeals(credential, { status: status || undefined, limit: PAGE_SIZE, offset }) : Promise.resolve({ items: [], total: 0, offset: 0, limit: PAGE_SIZE })),
    [credential, canRead, status, offset],
  );

  const rows = state.data?.items ?? []; // 当前页申诉单
  const total = state.data?.total ?? 0; // 同条件总数

  return (
    <div className="page">
      <header className="page-head">
        <h1>申诉队列</h1>
        <p className="page-desc">查看用户对帖子 / 回复处置结果的申诉与当前处理状态；本页只读，申诉的同意 / 驳回动作不在本轮接线范围。</p>
      </header>

      {!canRead ? <div className="panel hint">当前身份缺少 content:write 权限，无法查看申诉队列。</div> : null}

      <section className="panel">
        <div className="panel-head">
          <h3>申诉单</h3>
          <span className="muted">共 {total} 条</span>
          <button type="button" className="btn ghost" onClick={state.reload}>刷新</button>
        </div>

        {/* 状态筛选：空串为全量；切换回到第一页 */}
        <div className="form inline">
          <label>状态
            <select value={status} onChange={(event) => { setStatus(event.target.value as '' | 'pending' | 'accepted' | 'rejected'); setOffset(0); }}>
              <option value="">全部</option>
              <option value="pending">待处理</option>
              <option value="accepted">已通过</option>
              <option value="rejected">已驳回</option>
            </select>
          </label>
        </div>

        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null}
        {state.error ? <AdminErrorBar message={describeError(state.error)} onRetry={state.reload} /> : null}
        {!state.loading && !state.error && rows.length === 0 ? (
          <AdminEmptyState kind="data" title="暂无申诉单" hint="用户对处置结果发起申诉后，记录会出现在这里。" />
        ) : null}

        {rows.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>申诉单</th>
                  <th>被申诉内容</th>
                  <th>理由</th>
                  <th>状态</th>
                  <th>处理</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <code>{row.id.slice(0, 12)}</code>
                      <div className="muted">申诉人 {row.user_name ?? row.user_id}</div>
                      <div className="muted">提交 {row.created_at.slice(0, 16)}</div>
                    </td>
                    <td>
                      {row.target_type === 'thread' ? '帖子' : '回复'}
                      <div className="muted">{row.thread_title ?? row.post_excerpt ?? <code>{row.target_id}</code>}</div>
                    </td>
                    <td>{row.reason || '—'}</td>
                    <td><span className="badge draft">{STATUS_LABEL[row.status] ?? row.status}</span></td>
                    <td>
                      {row.handled_by ? <div className="muted">处理人 {row.handled_by}</div> : null}
                      {row.handled_note ? <div className="muted">备注：{row.handled_note}</div> : null}
                      {row.handled_at ? <div className="muted">处理于 {row.handled_at.slice(0, 16)}</div> : <span className="muted">—</span>}
                    </td>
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
} // Appeals 结束
