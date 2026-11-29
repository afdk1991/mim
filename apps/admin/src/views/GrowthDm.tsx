/** 成长私信：运营按条件或指定用户，发送一条系统身份私信。
 *
 * 复用点：沿用现有 IM 会话与消息表、现有 RBAC（messaging:write）与现有后台外壳；
 * 本页只负责挑选受众、预览人数、幂等发送与查看批次台账。
 */

import { useState } from 'react'; // 本地状态
import type { Credential, GrowthDmAudienceInput, GrowthDmPreview, UserListRow } from '../api'; // 接口类型
import {
  ApiError, // 结构化错误
  describeError, // 错误文案
  listCampaignDeliveries, // 批次受众明细（只读）
  listGrowthDmCampaigns, // 批次台账
  listUsers, // 复用现有用户检索
  previewGrowthDm, // 受众预览
  sendGrowthDm, // 幂等发送
} from '../api'; // 接口方法
import { useAsync } from '../hooks'; // 异步加载
import { AdminConfirmDialog, AdminEmptyState, AdminErrorBar, AdminFieldError, AdminSkeleton } from '../components'; // 共享展示组件 + 确认弹窗 + 字段错误

/** 台账 / 受众明细每页条数 */
const PAGE_SIZE = 20;

/** 界面入参：当前凭证与权限集合 */
interface Props {
  credential: Credential; // 后台凭证
  permissions: string[]; // 当前身份权限码
} // Props 结束

/** 生成一个可读的幂等键：日期 + 随机串，运营可改，重复提交同一键不会二次群发 */
function makeDedupeKey(): string {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // 日期片段
  const rand = Math.random().toString(36).slice(2, 8); // 随机片段
  return `growthdm:${day}:${rand}`; // 形如 growthdm:20261115:ab12cd
} // makeDedupeKey 结束

/** 成长私信页面 */
export function GrowthDm({ credential, permissions }: Props) {
  const canWrite = permissions.includes('messaging:write'); // 是否具备发送权限
  const [title, setTitle] = useState(''); // 批次标题
  const [body, setBody] = useState(''); // 私信正文
  const [linkUrl, setLinkUrl] = useState(''); // 跳转地址
  const [linkLabel, setLinkLabel] = useState(''); // 跳转按钮文案
  const [dedupeKey, setDedupeKey] = useState(makeDedupeKey()); // 幂等键
  const [mode, setMode] = useState<'filters' | 'users'>('filters'); // 受众模式
  const [region, setRegion] = useState<'' | 'cn' | 'global'>(''); // 地区筛选
  const [createdAfter, setCreatedAfter] = useState(''); // 注册时间下界
  const [createdBefore, setCreatedBefore] = useState(''); // 注册时间上界
  const [query, setQuery] = useState(''); // 昵称 / Mim ID 关键词
  const [limit, setLimit] = useState(500); // 单批上限
  const [userQuery, setUserQuery] = useState(''); // 指定用户检索词
  const [userResults, setUserResults] = useState<UserListRow[]>([]); // 检索结果
  const [selected, setSelected] = useState<UserListRow[]>([]); // 已选用户
  const [preview, setPreview] = useState<GrowthDmPreview | null>(null); // 预览结果
  const [busy, setBusy] = useState(false); // 请求进行中
  const [error, setError] = useState<string | null>(null); // 错误文案
  const [notice, setNotice] = useState<string | null>(null); // 成功提示
  // 台账状态筛选：缺省全部；分页偏移
  const [campaignStatus, setCampaignStatus] = useState<'' | 'sending' | 'sent' | 'failed'>('');
  const [campaignOffset, setCampaignOffset] = useState(0);
  // 批次台账：状态 / 分页变化时重新请求，回读真实 total
  const campaignsState = useAsync(
    () => listGrowthDmCampaigns(credential, { status: campaignStatus || undefined, limit: PAGE_SIZE, offset: campaignOffset }),
    [credential, campaignStatus, campaignOffset],
  );
  // 受众明细抽屉：当前展开的批次 ID；为空时不发明细请求
  const [detailCampaignId, setDetailCampaignId] = useState<string | null>(null);
  const [detailOffset, setDetailOffset] = useState(0);
  // 受众明细：按批次分页只读，不回私信正文
  const deliveriesState = useAsync(
    () => (detailCampaignId ? listCampaignDeliveries(credential, detailCampaignId, { limit: PAGE_SIZE, offset: detailOffset }) : Promise.resolve({ items: [], total: 0, limit: PAGE_SIZE, offset: 0 })),
    [credential, detailCampaignId, detailOffset],
  );
  // 链接字段级错误：跳转地址 / 按钮文案就地红字
  const [linkErrors, setLinkErrors] = useState<{ linkUrl?: string; linkLabel?: string }>({});
  // 待确认群发：非空时弹出共享确认弹窗，确认后才真正发信
  const [confirmSend, setConfirmSend] = useState(false);

  /** 跳转地址本地校验：留空视为不带链接；站内路径以 / 开头，外链必须 http/https；返回错误文案，通过返回 null */
  function validateLinkUrl(url: string): string | null {
    const value = url.trim();
    if (!value) return null;
    if (value.startsWith('/')) return null;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? null : '仅支持 http/https 链接或站内路径';
    } catch {
      return '链接格式不正确';
    }
  } // validateLinkUrl 结束

  /** 组装受众条件：指定名单优先，否则用筛选条件；空条件返回 null 避免误发全量 */
  const buildAudience = (): GrowthDmAudienceInput | null => {
    if (mode === 'users') {
      if (selected.length === 0) return null; // 未选人
      return { user_ids: selected.map((u) => u.id) };
    }
    const audience: GrowthDmAudienceInput = { limit };
    if (region) audience.region = region;
    if (createdAfter) audience.created_after = `${createdAfter}T00:00:00.000Z`; // 当天零点
    if (createdBefore) audience.created_before = `${createdBefore}T23:59:59.999Z`; // 当天终点
    if (query.trim()) audience.query = query.trim();
    const hasCondition = Boolean(region || createdAfter || createdBefore || query.trim()); // 至少一个条件
    return hasCondition ? audience : null;
  }; // buildAudience 结束

  /** 统一执行异步动作并处理错误与提示 */
  const run = async (action: () => Promise<void>, success?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      if (success) setNotice(success);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : describeError(err));
    } finally {
      setBusy(false);
    }
  }; // run 结束

  /** 预览受众：只读，不写库 */
  const handlePreview = () =>
    run(async () => {
      const audience = buildAudience();
      if (!audience) throw new Error('请先选择用户或填写至少一个筛选条件');
      setPreview(await previewGrowthDm(credential, audience));
    });

  /** 发送前校验：链接字段本地校验通过后弹出共享确认弹窗；不直接发信 */
  const requestSend = () => {
    const urlError = validateLinkUrl(linkUrl); // 跳转地址校验
    const labelError = linkLabel.trim() && !linkUrl.trim() ? '填写了按钮文案但缺少跳转地址' : null; // 有文案无地址
    setLinkErrors({ linkUrl: urlError ?? undefined, linkLabel: labelError ?? undefined });
    if (urlError || labelError) { setError('请检查链接填写'); return; }
    setConfirmSend(true); // 进入确认弹窗
  }; // requestSend 结束

  /** 实际发送：dedupe_key 相同即幂等，重复点击只回执既有批次；仅在确认弹窗确认后调用 */
  const doSend = () =>
    run(async () => {
      const audience = buildAudience();
      if (!audience) throw new Error('请先选择用户或填写至少一个筛选条件');
      if (!title.trim() || !body.trim()) throw new Error('标题与正文不能为空');
      const result = await sendGrowthDm(credential, {
        dedupe_key: dedupeKey.trim(),
        title: title.trim(),
        body: body.trim(),
        link_url: linkUrl.trim() || undefined,
        link_label: linkLabel.trim() || undefined,
        audience,
      });
      setNotice(
        result.duplicate
          ? `幂等命中：该请求此前已发送过，本次未重复发信（批次 ${result.campaign.id}）`
          : `已发送 ${result.sent_count} 条系统私信（批次 ${result.campaign.id}）`,
      );
      setPreview(null); // 发送后清空预览
      campaignsState.reload(); // 刷新台账
    });

  /** 确认弹窗受众规模文案：预览优先，其次按指定名单 / 筛选条件 */
  const confirmSize = preview ? `预计 ${preview.count} 人` : mode === 'users' ? `指定 ${selected.length} 人` : '按当前筛选条件';

  /** 指定用户检索：复用现有用户列表接口 */
  const handleSearchUsers = () =>
    run(async () => {
      const page = await listUsers(credential, { q: userQuery.trim() || undefined, limit: 10 });
      setUserResults(page.users);
    });

  /** 勾选 / 取消勾选用户 */
  const toggleUser = (user: UserListRow) => {
    setSelected((prev) => (prev.some((u) => u.id === user.id) ? prev.filter((u) => u.id !== user.id) : [...prev, user]));
  }; // toggleUser 结束

  // 台账当前页批次与总数；受众明细当前页行与总数
  const campaigns = campaignsState.data?.campaigns ?? [];
  const campaignTotal = campaignsState.data?.total ?? 0;
  const deliveries = deliveriesState.data?.items ?? [];
  const deliveryTotal = deliveriesState.data?.total ?? 0;

  /** 展开 / 收起某批次的受众明细，切换批次时复位明细分页 */
  function toggleDetail(campaignId: string) {
    setDetailCampaignId((prev) => (prev === campaignId ? null : campaignId));
    setDetailOffset(0);
  } // toggleDetail 结束

  return (
    <div className="page">
      <header className="page-head">
        <h1>成长私信</h1>
        <p className="page-desc">
          复用现有 IM 会话：以系统身份向用户发送一对一私信，支持跳转与群发幂等。发件方固定显示为「成长私信」，不暴露管理员个人账号。
        </p>
      </header>
      {!canWrite && <div className="panel hint">当前账号缺少 messaging:write 权限，仅可查看批次台账。</div>}
      {error && <div className="panel error">{error}</div>}
      {notice && <div className="panel hint">{notice}</div>}

      <section className="panel">
        <div className="panel-head"><h3>编写私信</h3></div>
        <div className="form inline">
          <label className="grow">批次标题<input value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} placeholder="仅后台台账展示" /></label>
          <label className="grow">幂等键<input value={dedupeKey} onChange={(e) => setDedupeKey(e.target.value)} /></label>
          <button type="button" className="btn ghost small" onClick={() => setDedupeKey(makeDedupeKey())}>重新生成</button>
        </div>
        <label className="field">正文<textarea value={body} maxLength={1000} rows={4} onChange={(e) => setBody(e.target.value)} placeholder="用户将在会话中看到的系统私信内容" /></label>
        <div className="form inline">
          <label className="grow">跳转地址<input
            value={linkUrl}
            maxLength={500}
            aria-invalid={Boolean(linkErrors.linkUrl)}
            onChange={(e) => { setLinkUrl(e.target.value); setLinkErrors((prev) => ({ ...prev, linkUrl: undefined })); }}
            placeholder="/pages/... 或 https://..."
          />
            <AdminFieldError text={linkErrors.linkUrl} />
          </label>
          <label className="grow">按钮文案<input
            value={linkLabel}
            maxLength={24}
            aria-invalid={Boolean(linkErrors.linkLabel)}
            onChange={(e) => { setLinkLabel(e.target.value); setLinkErrors((prev) => ({ ...prev, linkLabel: undefined })); }}
            placeholder="查看详情"
          />
            <AdminFieldError text={linkErrors.linkLabel} />
          </label>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h3>选择受众</h3></div>
        <div className="tabs">
          <button type="button" className={mode === 'filters' ? 'tab active' : 'tab'} onClick={() => setMode('filters')}>按条件</button>
          <button type="button" className={mode === 'users' ? 'tab active' : 'tab'} onClick={() => setMode('users')}>指定用户</button>
        </div>
        {mode === 'filters' ? (
          <div className="form inline">
            <label>地区
              <select value={region} onChange={(e) => setRegion(e.target.value as '' | 'cn' | 'global')}>
                <option value="">不限</option>
                <option value="cn">cn</option>
                <option value="global">global</option>
              </select>
            </label>
            <label>注册起<input type="date" value={createdAfter} onChange={(e) => setCreatedAfter(e.target.value)} /></label>
            <label>注册止<input type="date" value={createdBefore} onChange={(e) => setCreatedBefore(e.target.value)} /></label>
            <label className="grow">关键词<input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="昵称或 Mim ID" /></label>
            <label>上限<input type="number" min={1} max={2000} value={limit} onChange={(e) => setLimit(Math.max(1, Math.min(2000, Number(e.target.value) || 1)))} /></label>
          </div>
        ) : (
          <>
            <div className="form inline">
              <label className="grow">检索用户<input value={userQuery} onChange={(e) => setUserQuery(e.target.value)} placeholder="ID / 昵称 / 登录标识" /></label>
              <button type="button" className="btn ghost" disabled={busy} onClick={() => void handleSearchUsers()}>搜索</button>
            </div>
            {userResults.length > 0 && (
              <div className="deploy-columns">
                {userResults.map((u) => (
                  <label className="check" key={u.id}>
                    <input type="checkbox" checked={selected.some((s) => s.id === u.id)} onChange={() => toggleUser(u)} />
                    {u.display_name}（{u.id.slice(0, 8)}）
                  </label>
                ))}
              </div>
            )}
            <p className="muted">已选 {selected.length} 人：{selected.map((u) => u.display_name).join('、') || '无'}</p>
          </>
        )}
        <div className="deploy-columns">
          <button type="button" className="btn ghost" disabled={busy || !canWrite} onClick={() => void handlePreview()}>预览人数</button>
          <button type="button" className="btn primary" disabled={busy || !canWrite} onClick={requestSend}>发送私信</button>
        </div>
        {preview && (
          <div className="panel hint">
            <div>命中 {preview.count} 人</div>
            <div className="muted">
              {preview.sample.map((u) => `${u.display_name}${u.member_no ? `（${u.member_no}）` : ''}`).join('、') || '无样本'}
            </div>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>批次台账</h3>
          <span className="muted">共 {campaignTotal} 批</span>
        </div>
        {/* 台账状态筛选：sending / sent / failed，点选即生效并回到第一页 */}
        <div className="form inline">
          <label>状态
            <select
              value={campaignStatus}
              onChange={(e) => { setCampaignStatus(e.target.value as '' | 'sending' | 'sent' | 'failed'); setCampaignOffset(0); }}
            >
              <option value="">全部</option>
              <option value="sending">发送中</option>
              <option value="sent">已完成</option>
              <option value="failed">失败</option>
            </select>
          </label>
        </div>
        {campaignsState.loading && <AdminSkeleton variant="row" count={3} />}
        {campaignsState.error !== null && <AdminErrorBar message={describeError(campaignsState.error)} onRetry={campaignsState.reload} />}
        {!campaignsState.loading && campaignsState.error === null && campaigns.length === 0 ? (
          <AdminEmptyState kind="data" title="还没有发送记录" hint="发送成功后批次会在此留账。" />
        ) : null}
        {campaigns.map((row) => (
          <div className="deploy-row" key={row.id}>
            <div className="deploy-kv">
              <strong>{row.title}</strong>
              <span className="muted">{row.sent_count}/{row.target_count} · {row.status} · {row.created_at.slice(0, 16)}</span>
              <span className="muted">{row.body.slice(0, 60)}</span>
            </div>
            <div className="deploy-columns">
              <span className="muted">{row.dedupe_key}</span>
              {row.link_url && <span className="muted">{row.link_url}</span>}
              <button type="button" className="btn ghost small" onClick={() => toggleDetail(row.id)}>
                {detailCampaignId === row.id ? '收起明细' : '受众明细'}
              </button>
            </div>
          </div>
        ))}

        {/* 台账分页条：上一页 / 当前区间 / 下一页 */}
        {campaignTotal > 0 ? (
          <div className="pager">
            <button className="btn ghost" type="button" disabled={campaignOffset === 0} onClick={() => setCampaignOffset(Math.max(0, campaignOffset - PAGE_SIZE))}>上一页</button>
            <span className="muted">{campaignTotal === 0 ? '0 / 0' : `${campaignOffset + 1}-${Math.min(campaignOffset + PAGE_SIZE, campaignTotal)} / ${campaignTotal}`}</span>
            <button className="btn ghost" type="button" disabled={campaignOffset + PAGE_SIZE >= campaignTotal} onClick={() => setCampaignOffset(campaignOffset + PAGE_SIZE)}>下一页</button>
          </div>
        ) : null}

        {/* 受众明细抽屉：按批次分页只读；不回私信正文 */}
        {detailCampaignId ? (
          <div className="panel" style={{ marginTop: 'var(--sp-3)' }}>
            <div className="panel-head">
              <h3>受众明细</h3>
              <span className="muted">共 {deliveryTotal} 人</span>
              <button type="button" className="btn ghost" onClick={() => setDetailCampaignId(null)}>收起</button>
            </div>
            {deliveriesState.loading ? <AdminSkeleton variant="row" count={2} /> : null}
            {deliveriesState.error !== null ? <AdminErrorBar message={describeError(deliveriesState.error)} onRetry={deliveriesState.reload} /> : null}
            {!deliveriesState.loading && deliveries.length === 0 ? (
              <AdminEmptyState kind="data" title="暂无受众明细" hint="该批次尚未记录投递明细。" />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>用户</th><th>会话</th><th>消息</th><th>投递时间</th></tr></thead>
                  <tbody>
                    {deliveries.map((row) => (
                      <tr key={`${row.user_id}:${row.message_id ?? row.conversation_id ?? ''}`}>
                        <td>{row.user_name ?? row.user_id}</td>
                        <td><code>{row.conversation_id ?? '—'}</code></td>
                        <td><code>{row.message_id ?? '—'}</code></td>
                        <td>{row.created_at.slice(0, 16)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {deliveryTotal > 0 ? (
              <div className="pager">
                <button className="btn ghost" type="button" disabled={detailOffset === 0} onClick={() => setDetailOffset(Math.max(0, detailOffset - PAGE_SIZE))}>上一页</button>
                <span className="muted">{deliveryTotal === 0 ? '0 / 0' : `${detailOffset + 1}-${Math.min(detailOffset + PAGE_SIZE, deliveryTotal)} / ${deliveryTotal}`}</span>
                <button className="btn ghost" type="button" disabled={detailOffset + PAGE_SIZE >= deliveryTotal} onClick={() => setDetailOffset(detailOffset + PAGE_SIZE)}>下一页</button>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* 群发确认：共享弹窗替代原生 confirm，确认后才真正发信 */}
      <AdminConfirmDialog
        open={confirmSend}
        title="发送系统私信"
        message={`确认发送系统私信？受众：${confirmSize}。发送后不可撤回。`}
        confirmText="发送"
        onCancel={() => setConfirmSend(false)}
        onConfirm={() => {
          setConfirmSend(false);
          void doSend();
        }}
      />
    </div>
  );
} // GrowthDm 结束
