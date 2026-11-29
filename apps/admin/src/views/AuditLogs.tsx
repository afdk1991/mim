// 审计流水：查询后台敏感操作的留痕（操作人 / 动作 / 对象 / 结果 / 时间），并支持按当前条件导出
import { useEffect, useState } from 'react'; // 本地筛选、分页状态与直达条件同步
import type { Credential } from '../api'; // 凭证类型
import { describeError, listAuditLogs, exportAuditLogs } from '../api'; // 审计查询 / 导出 + 统一错误文案
import type { AuditExportFormat } from '../api'; // 导出格式类型
import { useAsync } from '../hooks'; // 统一异步加载
import { AdminEmptyState, AdminErrorBar, AdminSkeleton } from '../components'; // 共享展示组件

/** 其他视图跳入审计流水时携带的直达筛选条件；缺省字段按空串处理 */
export interface AuditPresetFilters {
  // 对象类型，如 realname / user
  target_type?: string;
  // 对象主键
  target_id?: string;
  // 操作人标识
  actor_id?: string;
} // AuditPresetFilters 结束

interface Props { // 视图入参
  credential: Credential; // 后台凭证
  permissions: string[]; // 当前身份权限码，用于提示只读
  // 直达筛选条件：从实名审核等视图跳入时预置，不新增端点
  initialFilters?: AuditPresetFilters | null;
} // Props 结束

/** 把直达条件归一化为筛选状态；未提供的字段回落为空串 */
function presetToFilters(preset: AuditPresetFilters | null | undefined) {
  return {
    action: '', // 动作码由视图侧手动再筛
    target_type: preset?.target_type ?? '',
    target_id: preset?.target_id ?? '',
    actor_id: preset?.actor_id ?? '',
    result: '' as '' | 'success' | 'failure',
    from: '', // 时间下界（ISO-8601），空串表示不限
    to: '', // 时间上界（ISO-8601），空串表示不限
  };
} // presetToFilters 结束

/** 筛选草稿 / 生效条件的统一类型：from/to 为 datetime-local 取值，提交后原样传给后端 */
type AuditFilters = ReturnType<typeof presetToFilters>;

/** 单页条数：审计行信息密度中等，20 条兼顾翻页成本与可读性 */
const PAGE_SIZE = 20;

/** 结果标签：成功 / 失败两态，失败行需要一眼识别 */
const RESULT_LABEL: Record<'success' | 'failure', string> = {
  success: '成功',
  failure: '失败',
};

/** 把明细对象序列化为可读 JSON；空对象直接显示短横线避免噪音 */
function formatDetail(detail: Record<string, unknown>): string {
  // 无字段时给占位符
  if (Object.keys(detail).length === 0) return '—';
  // 缩进两格便于阅读嵌套结构
  return JSON.stringify(detail, null, 2);
} // formatDetail 结束

/** 审计流水视图主体 */
export function AuditLogs({ credential, permissions, initialFilters }: Props) {
  // 只读身份（缺 rbac:read）时后端会 403，这里先给提示避免误以为页面坏了
  const canRead = permissions.includes('rbac:read');
  // 已提交的筛选条件：与输入框分离，避免每次敲键盘都发请求；初始可由其他视图直达预置
  const [filters, setFilters] = useState(() => presetToFilters(initialFilters));
  // 输入框草稿：点「查询」才写入 filters
  const [draft, setDraft] = useState(filters);
  // 当前页偏移
  const [offset, setOffset] = useState(0);
  // 导出进行中的格式：非空时两个导出按钮禁用，避免重复触发下载
  const [exporting, setExporting] = useState<AuditExportFormat | null>(null);
  // 导出失败提示：与列表错误条区分，独立展示
  const [exportError, setExportError] = useState<string | null>(null);

  // 直达条件变化（从其他视图跳入）时同步筛选并回到第一页
  useEffect(() => {
    const next = presetToFilters(initialFilters); // 归一化预置条件
    setFilters(next); // 生效条件同步
    setDraft(next); // 输入框草稿同步
    setOffset(0); // 回到第一页，避免越界
  }, [initialFilters]);
  // 流水查询：条件或分页变化时重新拉取
  const pageState = useAsync(
    () => listAuditLogs(credential, {
      action: filters.action.trim() || undefined, // 空串不作为条件
      target_type: filters.target_type.trim() || undefined, // 对象类型
      target_id: filters.target_id.trim() || undefined, // 对象主键
      actor_id: filters.actor_id.trim() || undefined, // 操作人
      result: filters.result || undefined, // 结果
      from: filters.from.trim() || undefined, // 时间下界（ISO-8601 闭区间）
      to: filters.to.trim() || undefined, // 时间上界（ISO-8601 闭区间）
      limit: PAGE_SIZE, // 固定单页条数
      offset, // 当前偏移
    }),
    [credential, filters, offset],
  ); // pageState 结束

  /** 把当前生效筛选映射为导出查询；导出不套分页，条件与列表同一套 WHERE */
  function filtersToExportQuery() {
    return {
      action: filters.action.trim() || undefined,
      target_type: filters.target_type.trim() || undefined,
      target_id: filters.target_id.trim() || undefined,
      actor_id: filters.actor_id.trim() || undefined,
      result: filters.result || undefined,
      from: filters.from.trim() || undefined,
      to: filters.to.trim() || undefined,
    };
  } // filtersToExportQuery 结束

  /** 触发浏览器保存导出 Blob；文件名带本地时间戳便于归档，链接用完即回收 */
  function saveBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob); // 生成本地临时下载地址
    const anchor = document.createElement('a'); // 隐藏锚点承载 download 属性
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click(); // 触发下载
    anchor.remove(); // 移出 DOM
    URL.revokeObjectURL(url); // 回收临时地址，避免内存滞留
  } // saveBlob 结束

  /** 导出当前条件流水：format 决定 JSON / CSV；后端封顶 5000 条，不套分页 */
  async function handleExport(format: AuditExportFormat): Promise<void> {
    setExporting(format); // 标记进行中，按钮禁用
    setExportError(null); // 清掉上一次导出失败提示
    try {
      const blob = await exportAuditLogs(credential, filtersToExportQuery(), format);
      // 本地时间戳：文件名归档用，不参与后端筛选
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      saveBlob(blob, `audit-logs-${stamp}.${format}`);
    } catch (error) {
      setExportError(describeError(error)); // 透出后端业务错误码与文案
    } finally {
      setExporting(null); // 解除进行中标记
    }
  } // handleExport 结束

  /** 提交筛选：条件变化时回到第一页，避免落在越界偏移上 */
  function apply() {
    setFilters(draft); // 草稿写入生效条件
    setOffset(0); // 重置分页
  } // apply 结束

  /** 重置筛选：清空草稿与已生效条件 */
  function reset() {
    // 空条件对象：动作 / 对象 / 操作人 / 结果 / 时间范围全部回落空串
    const empty: AuditFilters = { action: '', target_type: '', target_id: '', actor_id: '', result: '', from: '', to: '' };
    setDraft(empty); // 清空草稿
    setFilters(empty); // 清空生效条件
    setOffset(0); // 回到第一页
  } // reset 结束

  // 当前页数据与总数
  const items = pageState.data?.items ?? [];
  const total = pageState.data?.total ?? 0;

  return (
    <div className="page">
      {/* 页头：标题与敏感操作说明 */}
      <header className="page-head">
        <h1>审计流水</h1>
        <p className="page-desc">记录建号、重置口令、角色授予与撤销、提现审核打款、商品改价、套餐增删等敏感操作；口令、令牌、证件号与收款账号等敏感值不会写入明细。</p>
      </header>

      {/* 只读身份提示：缺 rbac:read 时后端 403，先给可读说明 */}
      {!canRead && <div className="panel hint">当前账号缺少 rbac:read 权限，无法查看审计流水。</div>}

      {/* 筛选面板：动作码 / 对象类型 / 对象主键 / 操作人 / 结果，草稿点查询后生效 */}
      <section className="panel">
        <div className="panel-head">
          <h3>筛选</h3>
          <button type="button" className="btn ghost" onClick={pageState.reload}>刷新</button>
        </div>
        <div className="form inline">
          <label>动作码
            <input
              value={draft.action}
              onChange={(event) => setDraft({ ...draft, action: event.target.value })}
              placeholder="如 withdrawal.approve"
            />
          </label>
          <label>对象类型
            <input
              value={draft.target_type}
              onChange={(event) => setDraft({ ...draft, target_type: event.target.value })}
              placeholder="如 user / product"
            />
          </label>
          <label>对象主键
            <input
              value={draft.target_id}
              onChange={(event) => setDraft({ ...draft, target_id: event.target.value })}
              placeholder="需同时填写对象类型"
            />
          </label>
          <label>操作人
            <input
              value={draft.actor_id}
              onChange={(event) => setDraft({ ...draft, actor_id: event.target.value })}
              placeholder="用户 ID 或 admin-bootstrap"
            />
          </label>
          <label>结果
            <select value={draft.result} onChange={(event) => setDraft({ ...draft, result: event.target.value as '' | 'success' | 'failure' })}>
              <option value="">全部</option>
              <option value="success">成功</option>
              <option value="failure">失败</option>
            </select>
          </label>
          <label>开始时间
            <input
              type="datetime-local"
              value={draft.from}
              onChange={(event) => setDraft({ ...draft, from: event.target.value })}
            />
          </label>
          <label>结束时间
            <input
              type="datetime-local"
              value={draft.to}
              onChange={(event) => setDraft({ ...draft, to: event.target.value })}
            />
          </label>
          <button type="button" className="btn primary" disabled={!canRead} onClick={apply}>查询</button>
          <button type="button" className="btn ghost" onClick={reset}>重置</button>
        </div>
      </section>

      {/* 流水面板：逐条展示审计条目，明细默认折叠在 details 内 */}
      <section className="panel">
        <div className="panel-head">
          <h3>流水</h3>
          <span className="muted">共 {total} 条</span>
          {/* 导出：按当前生效条件导出，不套分页；后端封顶 5000 条 */}
          <div className="row">
            <button
              type="button"
              className="btn ghost"
              disabled={!canRead || exporting !== null}
              onClick={() => void handleExport('json')}
            >
              {exporting === 'json' ? '导出中…' : '导出 JSON'}
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={!canRead || exporting !== null}
              onClick={() => void handleExport('csv')}
            >
              {exporting === 'csv' ? '导出中…' : '导出 CSV'}
            </button>
          </div>
        </div>

        {/* 导出失败：独立错误条，不影响列表数据 */}
        {exportError ? <AdminErrorBar message={exportError} onRetry={() => setExportError(null)} /> : null}

        {/* 加载 / 错误 / 空态三种前置状态 */}
        {pageState.loading && <AdminSkeleton variant="row" count={3} />}
        {Boolean(pageState.error) && <AdminErrorBar message={describeError(pageState.error)} onRetry={pageState.reload} />}
        {items.length === 0 && !pageState.loading && !pageState.error ? (
          <AdminEmptyState kind="search" title="当前筛选下没有审计记录" hint="调整上方筛选条件后重新查询。" />
        ) : null}

        {/* 逐条渲染：标题行给动作与对象，徽标标成功/失败，元信息行给时间/操作人/区域/IP/请求号 */}
        {items.map((row) => (
          <article className="panel" key={row.id} style={{ marginBottom: 'var(--sp-3)' }}>
            <div className="panel-head">
              <h3>{row.action} · {row.target_type}{row.target_id ? `:${row.target_id}` : ''}</h3>
              <span className={`badge ${row.result === 'success' ? 'success' : 'warning'}`}>{RESULT_LABEL[row.result]}</span>
            </div>
            {/* 元信息键值行：缺省字段回显短横线 */}
            <div className="deploy-kv">
              <span>时间 {row.created_at.slice(0, 19).replace('T', ' ')}</span>
              <span>操作人 {row.actor_id ?? '—'}</span>
              <span>区域 {row.region ?? '—'}</span>
              <span>IP {row.ip ?? '—'}</span>
              <span>请求 {row.request_id ?? '—'}</span>
            </div>
            {/* 明细折叠区：请求/响应摘要，展开后本地阅读 */}
            <details style={{ marginTop: 'var(--sp-2)' }}>
              <summary className="muted">操作明细（请求 / 响应摘要，本地展开）</summary>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }}>{formatDetail(row.detail)}</pre>
            </details>
          </article>
        ))}

        {/* 分页条：上一页 / 当前区间 / 下一页，按 PAGE_SIZE 翻页 */}
        <div className="pager">
          <button className="btn ghost" type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
          <span className="muted">{total === 0 ? '0 / 0' : `${offset + 1}-${Math.min(offset + PAGE_SIZE, total)} / ${total}`}</span>
          <button className="btn ghost" type="button" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
        </div>
      </section>
    </div>
  );
} // AuditLogs 结束
