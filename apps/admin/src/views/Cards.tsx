// 充值卡密管理：批量生成、用量统计、作废与物理删除；用户在前台充值页输入卡密兑换余额
import { useState } from 'react'; // 批量生成表单与最近一批回显
import { describeError } from '../api'; // 统一错误文案
import type { Credential } from '../api'; // 凭证类型
import { createAdminCardBatch, deleteAdminCard, listAdminCards, voidAdminCard } from '../api-shop-admin'; // 卡密四类操作
import type { AdminCard, CardStatusFilter } from '../api-shop-admin'; // 卡密视图与状态筛选类型
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminConfirmDialog, AdminEmptyState, AdminErrorBar, AdminFieldError, AdminSkeleton } from '../components'; // 共享展示组件 + 确认弹窗

/** 每页条数：卡密台账分页口径 */
const PAGE_SIZE = 20;

/** 入参：凭证与实时权限码 */
interface Props {
  credential: Credential; // 凭证
  permissions: string[]; // 实时权限码
}

/** 单批生成上限：与后端 cardBatchSchema 的 count.max(500) 一致 */
const MAX_BATCH = 500;

/** 分转元，保留两位小数 */
function formatYuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`; // 金额统一走分存储
}

/** 元串转分：非法或非正数返回 null */
function toCents(raw: string): number | null {
  const value = Number(raw); // 先按数字解析
  if (!Number.isFinite(value) || value <= 0) return null; // 面额必须为正
  return Math.round(value * 100); // 统一按分四舍五入
}

/** 单张卡密的状态文案与徽标：作废优先于兑换 */
function cardState(row: AdminCard): { label: string; className: string } {
  if (row.voided) return { label: '已作废', className: 'badge danger' }; // 作废态
  if (row.status === 'used') return { label: '已兑换', className: 'badge archived' }; // 已核销
  return { label: '未使用', className: 'badge active' }; // 可兑换
}

/** 卡密面板：嵌在商品管理的「卡密」页签内 */
export function Cards({ credential, permissions }: Props) {
  const canWrite = permissions.includes('commerce:write'); // 与后端 requireCommerceWrite 对齐
  // 状态筛选草稿：点查询才写入生效条件
  const [statusDraft, setStatusDraft] = useState<'' | CardStatusFilter>('');
  const [appliedStatus, setAppliedStatus] = useState<'' | CardStatusFilter>('');
  // 分页偏移
  const [offset, setOffset] = useState(0);
  // 卡密列表：状态 / 分页变化时重新请求；stats 为全量聚合，不随筛选分页变化
  const state = useAsync(
    () => listAdminCards(credential, { status: appliedStatus || undefined, limit: PAGE_SIZE, offset }),
    [credential, appliedStatus, offset],
  );
  const [busy, setBusy] = useState(false); // 写操作进行中
  const [notice, setNotice] = useState(''); // 成功提示
  const [error, setError] = useState(''); // 接口错误
  const [amount, setAmount] = useState(''); // 面额（元）
  const [count, setCount] = useState('10'); // 生成张数
  const [errors, setErrors] = useState<Record<string, string>>({}); // 字段错误
  const [batch, setBatch] = useState<AdminCard[]>([]); // 最近一批生成的卡密
  const cards = state.data?.cards ?? []; // 当前页卡密
  const stats = state.data?.stats; // 全量用量统计（跨筛选 / 分页聚合）
  const total = state.data?.total ?? 0; // 同条件总数
  // 待作废卡密：非空时弹出共享确认弹窗，确认后才走作废接口
  const [confirmVoid, setConfirmVoid] = useState<AdminCard | null>(null);

  /** 提交卡密状态筛选：草稿写入生效条件并回到第一页 */
  function applyCardFilter() {
    setAppliedStatus(statusDraft);
    setOffset(0);
  } // applyCardFilter 结束

  /** 重置卡密状态筛选：清空草稿与生效条件，回到第一页 */
  function resetCardFilter() {
    setStatusDraft('');
    setAppliedStatus('');
    setOffset(0);
  } // resetCardFilter 结束

  /** 本地复制文本：逐条 / 批量复制都走剪贴板，不新增导出端点；失败给可读提示 */
  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard?.writeText(text); // 写入剪贴板
      setNotice(`已复制${label}`);
    } catch {
      setError('复制失败，请手动选择文本复制');
    }
  } // copyText 结束

  /** 统一执行写操作：成功后提示并刷新列表，失败统一转文案 */
  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true); // 进入忙碌态
    setError(''); // 清空接口错误
    setNotice(''); // 清空旧提示
    try {
      await action(); // 执行写请求
      setNotice(success); // 成功文案
      state.reload(); // 刷新列表与统计
    } catch (err) {
      setError(describeError(err)); // 业务错误直接展示
    } finally {
      setBusy(false); // 退出忙碌态
    }
  }

  /** 批量生成：先就地校验面额与张数，通过后再发请求 */
  function submitBatch() {
    const nextErrors: Record<string, string> = {}; // 收集字段错误
    const cents = toCents(amount.trim()); // 元转分
    if (cents === null || cents < 1) nextErrors.amount = '面额需为不小于 0.01 元的金额'; // 后端下限 1 分
    const total = Number(count.trim()); // 张数
    if (!Number.isInteger(total) || total < 1 || total > MAX_BATCH) nextErrors.count = `张数需为 1-${MAX_BATCH} 的整数`;
    setErrors(nextErrors); // 渲染错误
    if (Object.keys(nextErrors).length > 0) return; // 有错不发请求
    void run(async () => {
      const result = await createAdminCardBatch(credential, { amount_cents: cents as number, count: total }); // 批量生成
      setBatch(result.cards); // 回显本批卡密，方便立即复制分发
      setAmount(''); // 成功后清空面额，避免误触重复生成
    }, `已生成 ${total} 张面额 ${formatYuan(cents as number)} 的卡密`); // 成功文案
  }

  /** 实际作废卡密：仅在共享确认弹窗确认后调用；已兑换卡密后端会拒绝 */
  function doVoid(row: AdminCard) {
    void run(() => voidAdminCard(credential, row.code), `卡密 ${row.code} 已作废`); // 执行作废
  }

  /** 删除：物理清除不可恢复，要求手输完整卡密作为二次确认 */
  function deleteCard(row: AdminCard) {
    const typed = window.prompt(`删除为物理清除，记录不可恢复（作废可保留台账，删除不能）。\n确认删除卡密「${row.code}」？请输入完整卡密确认：`); // 二次确认
    if (typed === null) return; // 用户取消
    if (typed.trim() !== row.code) { // 输入不一致视为放弃，避免误删
      setError('输入的卡密与原值不一致，已取消删除'); // 就地提示
      return; // 不发请求
    } // 校验结束
    void run(() => deleteAdminCard(credential, row.code), `卡密 ${row.code} 已删除`); // 执行删除
  }

  return (
    <>
      {!canWrite ? <div className="hint">当前身份缺少 commerce:write 权限，只能查看卡密，不能生成、作废或删除。</div> : null}
      {notice ? <div className="success">{notice}</div> : null}
      {error ? <AdminErrorBar message={error} /> : null}

      <section className="panel">
        <div className="panel-head">
          <h3>批量生成卡密</h3>
          <span className="muted">单批最多 {MAX_BATCH} 张，生成后立即生效</span>
        </div>
        <div className="form inline">
          <label>
            面额（元）
            <input
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              placeholder="10.00"
              inputMode="decimal"
              aria-invalid={Boolean(errors.amount)}
            />
            <AdminFieldError text={errors.amount} />
          </label>
          <label>
            生成张数
            <input
              value={count}
              onChange={(event) => setCount(event.target.value)}
              placeholder="10"
              inputMode="numeric"
              aria-invalid={Boolean(errors.count)}
            />
            <AdminFieldError text={errors.count} />
          </label>
        </div>
        <div className="row" style={{ marginTop: 'var(--sp-3)' }}>
          <button type="button" className="btn primary" disabled={busy || !canWrite} onClick={submitBatch}>
            批量生成
          </button>
        </div>

        {batch.length > 0 ? (
          <div style={{ marginTop: 'var(--sp-3)' }}>
            <div className="panel-head">
              <h3>最近一批 · 共 {batch.length} 张</h3>
              <span className="muted">刷新页面后本批回显会消失，卡密仍保存在下方列表</span>
              <button
                type="button"
                className="btn ghost small"
                onClick={() => void copyText(batch.map((card) => card.code).join('\n'), '本批卡密')}
              >
                复制本批
              </button>
            </div>
            <textarea readOnly value={batch.map((card) => card.code).join('\n')} rows={Math.min(batch.length, 6)} />
          </div>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>卡密列表</h3>
          <span className="muted">
            {stats ? `共 ${stats.total} 张 · 未使用 ${stats.unused} · 已兑换 ${stats.used} · 已作废 ${stats.voided}` : '统计加载中…'}
          </span>
          <button
            type="button"
            className="btn ghost small"
            disabled={cards.length === 0}
            onClick={() => void copyText(cards.map((row) => row.code).join('\n'), '列表卡密')}
          >
            复制列表
          </button>
        </div>

        {/* 服务端状态筛选：未使用 / 已兑换 / 已作废，点查询后生效；不提供明文批量导出端点 */}
        <div className="form inline">
          <label>状态
            <select value={statusDraft} onChange={(event) => setStatusDraft(event.target.value as '' | CardStatusFilter)}>
              <option value="">全部</option>
              <option value="unused">未使用</option>
              <option value="used">已兑换</option>
              <option value="voided">已作废</option>
            </select>
          </label>
          <button type="button" className="btn primary" onClick={applyCardFilter}>查询</button>
          <button type="button" className="btn ghost" onClick={resetCardFilter}>重置</button>
        </div>

        <div className="hint">作废：保留台账并把卡密标记为不可兑换，可随时回查；删除：从数据库物理清除、不可恢复，仅未兑换或已作废的卡密可删（用于清理测试或探针记录）。删除会写入审计流水。</div>

        {state.loading ? <AdminSkeleton variant="row" count={3} /> : null}
        {state.error ? <AdminErrorBar message={`列表加载失败：${describeError(state.error)}`} onRetry={state.reload} /> : null}
        {!state.loading && !state.error && cards.length === 0 ? (
          <AdminEmptyState
            kind="data"
            title="还没有卡密"
            hint="下一步：在上方填写面额与张数点「批量生成」，把生成的卡密发给用户，用户可在充值页输入兑换余额。"
          />
        ) : null}

        {cards.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>卡密</th>
                <th>面额</th>
                <th>状态</th>
                <th>生成时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {cards.map((row) => {
                const view = cardState(row); // 状态文案与徽标
                const locked = row.voided || row.status === 'used'; // 已作废或已兑换不可再作废
                return (
                  <tr key={row.id}>
                    <td>
                      <code>{row.code}</code>
                    </td>
                    <td>{formatYuan(row.amount_cents)}</td>
                    <td>
                      <span className={view.className}>{view.label}</span>
                      {row.used_at ? <div className="muted">兑换于 {row.used_at.slice(0, 16)}</div> : null}
                      {row.voided_at ? <div className="muted">作废于 {row.voided_at.slice(0, 16)}</div> : null}
                    </td>
                    <td>{row.created_at.slice(0, 16)}</td>
                    <td>
                      {canWrite ? (
                        <div className="row" style={{ gap: 'var(--sp-2)' }}>
                          <button
                            type="button"
                            className="btn ghost small"
                            onClick={() => void copyText(row.code, ` ${row.code}`)}
                          >
                            复制
                          </button>
                          <button
                            type="button"
                            className="btn ghost small"
                            disabled={busy || locked}
                            title={locked ? '已兑换或已作废的卡密不能再次作废' : '作废后不可再兑换'}
                            onClick={() => setConfirmVoid(row)}
                          >
                            作废
                          </button>
                          <button
                            type="button"
                            className="btn danger small"
                            disabled={busy || row.status === 'used'}
                            title={row.status === 'used' ? '已兑换卡密对应真实入账，不能删除' : '物理清除，删除后不可恢复'}
                            onClick={() => deleteCard(row)}
                          >
                            删除
                          </button>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}

        {/* 卡密分页条：上一页 / 当前区间 / 下一页；统计仍为全量口径 */}
        <div className="pager">
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span>
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>

        {cards.length > 0 ? <div className="hint">当前页为服务端分页结果；卡密明文不提供批量导出，复制仅用于当前页分发核对。</div> : null}
      </section>

      {/* 作废确认：共享弹窗替代原生 confirm，确认后才走作废接口 */}
      <AdminConfirmDialog
        open={confirmVoid !== null}
        title="作废卡密"
        message={confirmVoid ? `确认作废卡密「${confirmVoid.code}」？作废后不可再兑换，且不可撤销。` : ''}
        confirmText="作废"
        danger
        onCancel={() => setConfirmVoid(null)}
        onConfirm={() => {
          if (confirmVoid) doVoid(confirmVoid);
          setConfirmVoid(null);
        }}
      />
    </>
  );
}
