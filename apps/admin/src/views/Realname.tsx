// 实名审核队列：脱敏信息审阅、通过 / 驳回流转
import { useState } from 'react'; // 驳回输入状态
import type { Credential, RealnameQueueItem } from '../api'; // 类型
import { describeError, listRealnameQueue, reviewRealname } from '../api'; // 实名 API
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

interface Props { // 入参
  credential: Credential; // 凭证
  permissions: string[]; // 权限
  // 视图跳转：跳到审计流水并带本申请的直达筛选条件
  onNavigate?: (view: 'auditLogs', preset: { target_type?: string; target_id?: string; actor_id?: string }) => void;
} // Props 结束

/** 证件类型中文名 */
const ID_TYPE: Record<string, string> = { id_card: '身份证', passport: '护照', other: '其他证件' }; // 类型文案

/** 每页条数：实名队列分页口径 */
const PAGE_SIZE = 20;

/** 实名审核视图主体 */
export function Realname({ credential, permissions, onNavigate }: Props) { // 业务步骤
  const canRead = permissions.includes('user:read'); // 队列读权限
  const canReview = permissions.includes('rbac:write'); // 审核写权限
  // 状态筛选草稿：点查询才写入生效条件；分页偏移
  const [statusDraft, setStatusDraft] = useState<'' | 'pending' | 'approved' | 'rejected'>('');
  const [appliedStatus, setAppliedStatus] = useState<'' | 'pending' | 'approved' | 'rejected'>('');
  const [offset, setOffset] = useState(0);
  // 实名队列：状态 / 分页变化时重新请求，回读真实 total；脱敏口径不变
  const queueState = useAsync(
    () => (canRead ? listRealnameQueue(credential, { status: appliedStatus || undefined, limit: PAGE_SIZE, offset }) : Promise.resolve({ queue: [] as RealnameQueueItem[], total: 0, offset: 0, limit: PAGE_SIZE })),
    [credential, canRead, appliedStatus, offset],
  ); // 待审队列
  const [rejecting, setRejecting] = useState<{ id: string; reason: string } | null>(null); // 驳回表单
  const [error, setError] = useState(''); // 错误
  const [notice, setNotice] = useState(''); // 提示
  const [busy, setBusy] = useState(false); // 操作中

  /** 执行审核：通过无原因，驳回原因必填 */
  async function review(id: string, decision: 'approve' | 'reject', reason?: string) {
    setBusy(true); // 进入忙碌态
    setError(''); // 清空错误
    setNotice(''); // 清空提示
    try { // 业务步骤
      await reviewRealname(credential, id, { decision, reason: reason?.trim() || undefined }); // 提交审核
      setNotice(decision === 'approve' ? '已通过实名审核' : '已驳回实名申请'); // 结果提示
      setRejecting(null); // 收起驳回表单
      queueState.reload(); // 刷新队列
    } catch (err) {
      setError(describeError(err)); // 统一错误
    } finally {
      setBusy(false); // 退出忙碌态
    } // 业务步骤
  } // review 结束

  const queue = queueState.data?.queue ?? []; // 当前页队列数据
  const total = queueState.data?.total ?? 0; // 同条件总数

  return ( // 返回当前函数的处理结果
    <div className="page">{/* 执行当前业务步骤 */}
      <header className="page-head">{/* 执行当前业务步骤 */}
        <h1>实名审核</h1>
        <p className="page-desc">证件明文不入库，仅展示脱敏姓名与证件后四位；按提交时间先到先审。</p>
      </header>

      {!canRead && <div className="panel hint">当前账号缺少 user:read 权限，无法查看申请队列。</div>}
      {!canReview && canRead && <div className="panel hint">当前账号可查看队列，但没有 rbac:write 权限，不能执行审核。</div>}
      {error && <div className="panel error">{error}</div>}
      {notice && <div className="panel hint">{notice}</div>}

      <section className="panel">{/* 执行当前业务步骤 */}
        <div className="panel-head"><h3>实名审核队列</h3><span className="muted">{total} 条</span><button type="button" className="btn ghost" onClick={queueState.reload}>刷新</button></div>
        {/* 服务端状态筛选：pending / approved / rejected，点查询后生效 */}
        <div className="form inline">
          <label>状态
            <select value={statusDraft} onChange={(event) => setStatusDraft(event.target.value as '' | 'pending' | 'approved' | 'rejected')}>
              <option value="">全部</option>
              <option value="pending">待审核</option>
              <option value="approved">已通过</option>
              <option value="rejected">已驳回</option>
            </select>
          </label>
          <button type="button" className="btn primary" onClick={() => { setAppliedStatus(statusDraft); setOffset(0); }}>查询</button>
          <button type="button" className="btn ghost" onClick={() => { setStatusDraft(''); setAppliedStatus(''); setOffset(0); }}>重置</button>
        </div>
        {queueState.loading && <AdminSkeleton variant="row" count={3} />}
        {Boolean(queueState.error) && <AdminErrorBar message={describeError(queueState.error)} onRetry={queueState.reload} />}
        {queue.length === 0 && !queueState.loading && !queueState.error ? (
          <AdminEmptyState kind="data" title="暂无待审实名申请" hint="用户提交实名认证后，待审记录会出现在这里。" />
        ) : null}
        {queue.map((row) => (
          <article className="panel" key={row.id} style={{ marginBottom: 'var(--sp-3)' }}>{/* 执行当前业务步骤 */}
            <div className="panel-head"><h3>{row.name_masked} · {ID_TYPE[row.id_type] ?? row.id_type}</h3><span className="badge warning">{row.status}</span></div>
            <div className="deploy-kv">{/* 执行当前业务步骤 */}
              <span>证件后四位 {row.id_last4}</span>
              <span>用户 {row.user_id}</span>
              <span>通道 {row.provider}</span>
              <span>提交 {row.created_at.slice(0, 16)}</span>
            </div>
            <div className="deploy-columns">{/* 执行当前业务步骤 */}
              <button type="button" className="btn primary small" disabled={busy || !canReview} onClick={() => void review(row.id, 'approve')}>通过</button>
              <button type="button" className="btn ghost small" disabled={busy || !canReview} onClick={() => setRejecting({ id: row.id, reason: '' })}>驳回</button>
              {onNavigate ? (
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => onNavigate('auditLogs', { target_type: 'realname_record', target_id: row.id })}
                >
                  审计留痕
                </button>
              ) : null}
            </div>
            {rejecting?.id === row.id && (
              <div className="form inline" style={{ marginTop: 10 }}>{/* 执行当前业务步骤 */}
                <label className="grow">驳回原因<input value={rejecting.reason} onChange={(event) => setRejecting({ ...rejecting, reason: event.target.value })} placeholder="必填，将展示给申请人" /></label>
                <button type="button" className="btn primary" disabled={busy || rejecting.reason.trim().length === 0} onClick={() => void review(row.id, 'reject', rejecting.reason)}>确认驳回</button>
                <button type="button" className="btn ghost" onClick={() => setRejecting(null)}>取消</button>
              </div>
            )}
          </article>
        ))}

        {/* 实名队列分页条：上一页 / 当前区间 / 下一页 */}
        <div className="pager">
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span>
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>
      </section>
    </div>
  ); // 执行当前业务步骤
} // Realname 结束
