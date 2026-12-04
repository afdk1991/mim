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
const PAGE_SIZE = 20; // 与后端 limit 上限一致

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
  // 状态筛选：空串表示全量（后端无 all 转义，不传 status 即全量）
  const [status, setStatus] = useState<'' | 'pending' | 'accepted' | 'rejected'>(''); // 当前筛选项
  const [offset, setOffset] = useState(0); // 当前页偏移

  // 队列：状态 / 分页变化时重新请求，回读真实 total
  const state = useAsync(
    () => (canRead ? listAdminAppeals(credential, { status: status || undefined, limit: PAGE_SIZE, offset }) : Promise.resolve({ items: [], total: 0, offset: 0, limit: PAGE_SIZE })), // 无权限直接给空集，不发请求
    [credential, canRead, status, offset], // 依赖：凭证、权限、筛选、分页
  );

  const rows = state.data?.items ?? []; // 当前页申诉单
  const total = state.data?.total ?? 0; // 同条件总数

  return ( // 渲染入口
    <div className="page">
      <header className="page-head"> {/* 页头：标题 + 只读说明 */}
        <h1>申诉队列</h1> {/* 页面标题 */}
        <p className="page-desc">查看用户对帖子 / 回复处置结果的申诉与当前处理状态；本页只读，申诉的同意 / 驳回动作不在本轮接线范围。</p> {/* 只读口径说明 */}
      </header>

      {!canRead ? <div className="panel hint">当前身份缺少 content:write 权限，无法查看申诉队列。</div> : null} {/* 无权限时只给说明 */}

      <section className="panel"> {/* 主体面板 */}
        <div className="panel-head"> {/* 面板头：标题 / 总数 / 刷新 */}
          <h3>申诉单</h3> {/* 面板标题 */}
          <span className="muted">共 {total} 条</span> {/* 同条件总数 */}
          <button type="button" className="btn ghost" onClick={state.reload}>刷新</button> {/* 手动重跑请求 */}
        </div>

        <div className="form inline"> {/* 状态筛选行 */}
          <label>状态 {/* 筛选标签 */}
            <select value={status} onChange={(event) => { setStatus(event.target.value as '' | 'pending' | 'accepted' | 'rejected'); setOffset(0); }}> {/* 变更即写状态并回第一页 */}
              <option value="">全部</option> {/* 全量 */}
              <option value="pending">待处理</option> {/* 待处理 */}
              <option value="accepted">已通过</option> {/* 已通过 */}
              <option value="rejected">已驳回</option> {/* 已驳回 */}
            </select>
          </label>
        </div>

        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null} {/* 加载骨架 */}
        {state.error ? <AdminErrorBar message={describeError(state.error)} onRetry={state.reload} /> : null} {/* 错误条 + 重试 */}
        {!state.loading && !state.error && rows.length === 0 ? ( // 空态仅在既非加载又非错误时出现
          <AdminEmptyState kind="data" title="暂无申诉单" hint="用户对处置结果发起申诉后，记录会出现在这里。" />
        ) : null}

        {rows.length > 0 ? ( // 有数据才渲染表格，避免空表白框
          <div className="table-wrap"> {/* 横向滚动容器 */}
            <table className="table"> {/* 申诉单表格 */}
              <thead>
                <tr>
                  <th>申诉单</th> {/* 列：申诉单 */}
                  <th>被申诉内容</th> {/* 列：被申诉内容 */}
                  <th>理由</th> {/* 列：理由 */}
                  <th>状态</th> {/* 列：状态 */}
                  <th>处理</th> {/* 列：处理 */}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => ( // 逐行渲染申诉单
                  <tr key={row.id}>
                    <td>
                      <code>{row.id.slice(0, 12)}</code> {/* 单号只展示前 12 位，避免列宽溢出 */}
                      <div className="muted">申诉人 {row.user_name ?? row.user_id}</div> {/* 昵称缺失回落用户 ID */}
                      <div className="muted">提交 {row.created_at.slice(0, 16)}</div> {/* 时间截到分钟 */}
                    </td>
                    <td>
                      {row.target_type === 'thread' ? '帖子' : '回复'} {/* 目标类型中文口径 */}
                      <div className="muted">{row.thread_title ?? row.post_excerpt ?? <code>{row.target_id}</code>}</div> {/* 优先标题，其次摘要，最后 ID */}
                    </td>
                    <td>{row.reason || '—'}</td> {/* 未填理由给破折号 */}
                    <td><span className="badge draft">{STATUS_LABEL[row.status] ?? row.status}</span></td> {/* 状态徽章 */}
                    <td>
                      {row.handled_by ? <div className="muted">处理人 {row.handled_by}</div> : null} {/* 已处理才显示处理人 */}
                      {row.handled_note ? <div className="muted">备注：{row.handled_note}</div> : null} {/* 有备注才显示 */}
                      {row.handled_at ? <div className="muted">处理于 {row.handled_at.slice(0, 16)}</div> : <span className="muted">—</span>} {/* 处理时间或占位 */}
                    </td>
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
} // Appeals 结束
