/**
 * 社区「公告动态」页签：公告列表 / 更新日志时间线 / 推广计划卡片 / 社区动态。
 * 2026-11-15 起由独立 /announcements 页面并入社区，数据源仍是 /content/* 公开接口，
 * 不复制静态文案；任一接口失败或返回空数组时静默隐藏对应栏目，不报错、不白屏。
 * 同日 /news 的全站内容流并入「社区动态」子页签（仍走 GET /content/items），
 * /releases 的版本记录并入「更新日志」子页签，避免内容随页面下线而丢失。
 * 已登录运营可在本页签内增删改（复用 /admin/content/* 契约，挂 appearance:write 权限）；
 * 无会话或无权限时管理面板静默隐藏，公开面不受影响。
 */

import { useEffect, useState } from 'react'; // 状态与副作用
import { navigatePath, pathOf } from '../router'; // 资讯条目详情深链接
import type { Locale } from '@mim/i18n'; // 语言类型
import { api, errorText } from '../api'; // 接口客户端与错误文案翻译
import { EmptyState } from '../empty-state'; // 空态共享组件：插图 + 标题 + 说明
import { ListSkeleton } from '../components/list-skeleton'; // 列表骨架统一组件
import type { // 引入依赖、类型或本地模块绑定
  AnnouncementItem,
  ChangelogItem,
  ContentFeedItem,
  ContentFeedSource,
  PromotionItem,
  AnnouncementUpsertPayload,
  ChangelogUpsertPayload,
  PromotionUpsertPayload,
} from '../api'; // 内容条目与管理入参类型

interface Props { // 视图参数
  locale: Locale; // 当前界面语言
  hasSession?: boolean; // 是否已有会话；决定是否展示管理端
  initialTab?: ContentTab; // 从条目详情返回时直接落到对应子页签
} // 代码块结束

type ContentTab = 'announcements' | 'changelog' | 'promotions' | 'feed'; // 内部栏目切换（feed 为原 /news 内容流）

/** 按语言取文案。 */
function tr(locale: Locale, zh: string, en: string): string {
  return locale === 'en-US' ? en : zh; // 返回当前函数的处理结果
} // 代码块结束

/** ISO 时间截取日期部分；非法时间回落空串。 */
function fmtDate(iso?: string | null): string {
  if (!iso) return ''; // 条件分支：按判断结果选择后续处理路径
  const time = Date.parse(iso); // 常量 time：保存固定配置或一次性派生值
  return Number.isNaN(time) ? '' : new Date(time).toISOString().slice(0, 10); // 返回当前函数的处理结果
} // 代码块结束

/** 从标题 / 正文中提取语义版本号；无版本号返回 null。 */
function extractVersion(text?: string | null): number[] | null {
  const match = (text ?? '').match(/v?(\d+)\.(\d+)\.(\d+)/i); // 兼容 V0.0.10 与 0.0.10
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null; // 主 / 次 / 补丁
} // 代码块结束

/** 版本号倒序比较：有版本号的在前，无版本号的排最后。 */
function compareVersionDesc(a: string, b: string): number {
  const va = extractVersion(a); // 常量 va：保存固定配置或一次性派生值
  const vb = extractVersion(b); // 常量 vb：保存固定配置或一次性派生值
  if (va && vb) { // 两边都有版本号：逐段比较
    for (let i = 0; i < 3; i += 1) { // 主 / 次 / 补丁逐段比较
      if (va[i] !== vb[i]) return vb[i] - va[i]; // 倒序：b 大则排前
    } // 循环结束
    return 0; // 版本相同
  } // 代码块结束
  if (va) return -1; // a 有版本号，排前
  if (vb) return 1; // b 有版本号，排前
  return 0; // 都没有版本号：交由时间兜底
} // 代码块结束

/** 通用倒序：先按版本号，再按时间；无版本号的条目排最后。 */
function sortByVersionDesc<T>(items: T[], versionText: (item: T) => string, dateText: (item: T) => string): T[] {
  return [...items].sort((a, b) => { // 不修改接口原始顺序
    const byVersion = compareVersionDesc(versionText(a), versionText(b)); // 版本号优先
    if (byVersion !== 0) return byVersion; // 版本不同直接返回
    return dateText(b).localeCompare(dateText(a)); // 同版本 / 都无版本号时按时间倒序
  }); // 排序结束
} // 代码块结束

/** 全站内容流的来源徽标：三类来源在列表内可一眼区分。 */
function feedSourceLabel(locale: Locale, source: ContentFeedSource): string {
  if (source === 'community_thread') return tr(locale, '论坛主题', 'Forum thread'); // 论坛主题
  if (source === 'circle_post') return tr(locale, '圈子动态', 'Circle post'); // 圈子动态
  return tr(locale, '圈内公告', 'Circle notice'); // 圈内公告
} // 代码块结束

/** 推广状态文案：内部状态机不直接外显给普通用户。 */
function promoStatusText(locale: Locale, status: string): string {
  if (status === 'active') return tr(locale, '进行中', 'Active'); // 正在投放
  if (status === 'paused') return tr(locale, '已暂停', 'Paused'); // 暂停投放
  if (status === 'archived') return tr(locale, '已结束', 'Ended'); // 已归档
  return tr(locale, '—', '—'); // 未知取值不外显内部枚举
} // 代码块结束

/** 公告管理表单草稿。 */
interface AnnForm {
  title: string;
  body: string;
  level: 'info' | 'warning' | 'success' | 'danger';
  status: 'draft' | 'published' | 'archived';
  pinned: boolean;
  starts_at: string;
  ends_at: string;
} // 代码块结束

const EMPTY_ANN: AnnForm = { // 常量 EMPTY_ANN：保存固定配置或一次性派生值
  title: '',
  body: '',
  level: 'info',
  status: 'draft',
  pinned: false,
  starts_at: '',
  ends_at: '',
}; // 代码块结束

/** 更新日志管理表单草稿：changes 以换行 / 逗号分隔，提交时拆为数组。 */
interface ClForm {
  version: string;
  title: string;
  body: string;
  changes: string;
  published_at: string;
  status: 'draft' | 'published' | 'archived';
} // 代码块结束

const EMPTY_CL: ClForm = { version: '', title: '', body: '', changes: '', published_at: '', status: 'draft' }; // 常量 EMPTY_CL：保存固定配置或一次性派生值

/** 推广计划管理表单草稿。 */
interface PromoForm {
  name: string;
  summary: string;
  target_url: string;
  code: string;
  starts_at: string;
  ends_at: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  budget_cents: string;
} // 代码块结束

const EMPTY_PROMO: PromoForm = { name: '', summary: '', target_url: '', code: '', starts_at: '', ends_at: '', status: 'draft', budget_cents: '0' }; // 常量 EMPTY_PROMO：保存固定配置或一次性派生值

/** 三个可翻页公开栏目的首页页长（与后端默认 / 上限口径对齐，旧页长保留）。 */
const ANN_LIMIT = 20; // 公告首页条数
const CL_LIMIT = 30; // 更新日志首页条数
const FEED_LIMIT = 60; // 社区动态首页条数

/** 时间字符串：空串回落 null，便于后端 nullable 字段处理。 */
function isoOrNull(raw: string): string | null {
  return raw.trim() ? raw.trim() : null; // 返回当前函数的处理结果
} // 代码块结束

export function AnnouncementsPanel({ locale, hasSession = false, initialTab }: Props) { // 导出社区公告动态页签组件
  const [tab, setTab] = useState<ContentTab>(initialTab ?? 'announcements'); // 当前公开栏目
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]); // 公告清单
  const [changelog, setChangelog] = useState<ChangelogItem[]>([]); // 更新日志
  const [promotions, setPromotions] = useState<PromotionItem[]>([]); // 推广计划
  const [feed, setFeed] = useState<ContentFeedItem[]>([]); // 全站内容流（原 /news）
  const [annTotal, setAnnTotal] = useState(0); // 公告命中总数（同过滤条件真实 COUNT）
  const [clTotal, setClTotal] = useState(0); // 更新日志命中总数
  const [feedTotal, setFeedTotal] = useState(0); // 社区动态命中总数
  const [moreBusy, setMoreBusy] = useState(false); // 加载更多忙碌态：防重复点击
  const [moreError, setMoreError] = useState<string | null>(null); // 翻页独立错误：不影响已渲染清单
  const [loaded, setLoaded] = useState(false); // 首屏是否完成拉取（用于空态区分加载中）
  // 四个公开栏目各自的失败标记：allSettled 下互不阻塞，单栏失败给栏目级错误态 + 重试
  const [colErrors, setColErrors] = useState<Record<ContentTab, boolean>>({ announcements: false, changelog: false, promotions: false, feed: false });
  const [manageFailed, setManageFailed] = useState(false); // 三套管理清单全部失败：用于显式提示「无权限 / 不可用」

  // ===== 管理端状态：仅在 hasSession 时拉取与渲染 =====
  const [manageOpen, setManageOpen] = useState(false); // 管理面板展开态
  const [adminTab, setAdminTab] = useState<ContentTab>('announcements'); // 管理栏目
  const [manageAnn, setManageAnn] = useState<AnnouncementItem[]>([]); // 公告管理清单
  const [manageCl, setManageCl] = useState<ChangelogItem[]>([]); // 日志管理清单
  const [managePromo, setManagePromo] = useState<PromotionItem[]>([]); // 赋值：更新变量 const 的取值
  const [adminAllowed, setAdminAllowed] = useState(false); // 任一管理清单可访问才放行入口；401/403/离线静默隐藏 // 推广管理清单
  const [annForm, setAnnForm] = useState<AnnForm>(EMPTY_ANN); // 公告表单草稿
  const [clForm, setClForm] = useState<ClForm>(EMPTY_CL); // 日志表单草稿
  const [promoForm, setPromoForm] = useState<PromoForm>(EMPTY_PROMO); // 推广表单草稿
  const [editingAnn, setEditingAnn] = useState<string | null>(null); // 正在编辑的公告 id
  const [editingCl, setEditingCl] = useState<string | null>(null); // 正在编辑的日志 id
  const [editingPromo, setEditingPromo] = useState<string | null>(null); // 正在编辑的推广 id
  const [busy, setBusy] = useState(false); // 提交忙碌态
  const [notice, setNotice] = useState<string | null>(null); // 成功 / 失败提示

  /** 并行拉取四个公开栏目；各自失败回落空数组并记栏目级错误标记，互不影响。 */
  useEffect(() => {
    let cancelled = false; // 可变变量 cancelled：运行过程中会被重新赋值
    void Promise.allSettled([ // 执行当前业务步骤
      api.content.announcements({ limit: ANN_LIMIT }),
      api.content.changelog({ limit: CL_LIMIT }),
      api.content.promotions(),
      api.content.feed({ limit: FEED_LIMIT }),
    ]).then(([ann, cl, promo, feedRes]) => {
      if (cancelled) return; // 条件分支：按判断结果选择后续处理路径
      setAnnouncements(ann.status === 'fulfilled' ? ann.value.items : []);
      setAnnTotal(ann.status === 'fulfilled' ? ann.value.total : 0);
      setChangelog(cl.status === 'fulfilled' ? cl.value.items : []);
      setClTotal(cl.status === 'fulfilled' ? cl.value.total : 0);
      setPromotions(promo.status === 'fulfilled' ? promo.value.items : []);
      // 内容流按发布时间倒序，与原 /news 页面一致
      setFeed(feedRes.status === 'fulfilled' ? [...feedRes.value.items].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')) : []);
      setFeedTotal(feedRes.status === 'fulfilled' ? feedRes.value.total : 0);
      setColErrors({ // 逐栏目记录失败态，供栏目级错误条 + 局部重试渲染
        announcements: ann.status === 'rejected',
        changelog: cl.status === 'rejected',
        promotions: promo.status === 'rejected',
        feed: feedRes.status === 'rejected',
      });
      setLoaded(true);
    });
    return () => { cancelled = true; }; // 返回当前函数的处理结果
  }, []);

  /** 单栏目局部重试：只重拉当前栏目第一页，不影响其他已渲染清单。 */
  async function reloadColumn(col: ContentTab): Promise<void> {
    try {
      if (col === 'announcements') { // 公告栏目
        const d = await api.content.announcements({ limit: ANN_LIMIT });
        setAnnouncements(d.items);
        setAnnTotal(d.total);
      } else if (col === 'changelog') { // 更新日志栏目
        const d = await api.content.changelog({ limit: CL_LIMIT });
        setChangelog(d.items);
        setClTotal(d.total);
      } else if (col === 'promotions') { // 推广计划栏目
        const d = await api.content.promotions();
        setPromotions(d.items);
      } else { // 社区动态栏目
        const d = await api.content.feed({ limit: FEED_LIMIT });
        setFeed([...d.items].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')));
        setFeedTotal(d.total);
      }
      setColErrors((prev) => ({ ...prev, [col]: false })); // 重试成功：清掉该栏目错误标记
      setMoreError(null); // 重试成功：清掉翻页错误条
    } catch {
      setColErrors((prev) => ({ ...prev, [col]: true })); // 重试仍失败：保留错误态
    }
  } // reloadColumn 结束

  /** 加载更多：按已加载条数取下一页，去重追加并回写最新 total；失败只记独立错误条，已渲染清单保留。 */
  async function loadMore(col: ContentTab): Promise<void> {
    if (moreBusy) return; // 防重复点击
    setMoreBusy(true); // 进入忙碌态
    setMoreError(null); // 清掉上一轮翻页错误
    try {
      if (col === 'announcements') { // 公告栏目下一页
        const d = await api.content.announcements({ limit: ANN_LIMIT, offset: announcements.length });
        setAnnouncements((prev) => { const seen = new Set(prev.map((item) => item.id)); return [...prev, ...d.items.filter((item) => !seen.has(item.id))]; }); // 主键去重追加
        setAnnTotal(d.total); // 回写最新总数
      } else if (col === 'changelog') { // 更新日志栏目下一页
        const d = await api.content.changelog({ limit: CL_LIMIT, offset: changelog.length });
        setChangelog((prev) => { const seen = new Set(prev.map((item) => item.id)); return [...prev, ...d.items.filter((item) => !seen.has(item.id))]; });
        setClTotal(d.total);
      } else if (col === 'feed') { // 社区动态下一页
        const d = await api.content.feed({ limit: FEED_LIMIT, offset: feed.length });
        setFeed((prev) => { const seen = new Set(prev.map((item) => item.id)); return [...prev, ...d.items.filter((item) => !seen.has(item.id))].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')); }); // 合并后整体按时间倒序
        setFeedTotal(d.total);
      }
    } catch (err) { // 翻页失败：统一文案，已渲染清单不动
      setMoreError(errorText(locale, err));
    } finally {
      setMoreBusy(false); // 退出忙碌态
    }
  } // loadMore 结束

  /** 拉取三栏目管理清单（含草稿 / 归档）；未登录或无权限时静默隐藏管理面板。 */
  async function loadManage() {
    if (!hasSession) return; // 条件分支：按判断结果选择后续处理路径
    const [ann, cl, promo] = await Promise.allSettled([ // 赋值：更新变量 const 的取值
      api.content.manageAnnouncements(),
      api.content.manageChangelog(),
      api.content.managePromotions(),
    ]);
    setManageAnn(ann.status === 'fulfilled' ? ann.value.items : []);
    setManageCl(cl.status === 'fulfilled' ? cl.value.items : []);
    setManagePromo(promo.status === 'fulfilled' ? promo.value.items : []);
    // 三套管理清单同一权限码；任一可访问即视为有权；全部失败（401/403/离线）记管理不可用
    const settled = [ann, cl, promo];
    setAdminAllowed(settled.some((r) => r.status === 'fulfilled'));
    setManageFailed(settled.every((r) => r.status === 'rejected'));
  } // 代码块结束

  // ===== 公告管理 =====

  function startEditAnn(item: AnnouncementItem) { // 函数 startEditAnn：封装一段可复用的处理逻辑
    setEditingAnn(item.id);
    setAnnForm({
      title: item.title,
      body: item.body ?? '',
      level: item.level ?? 'info',
      status: item.status ?? 'draft',
      pinned: item.pinned,
      starts_at: fmtDate(item.starts_at),
      ends_at: fmtDate(item.ends_at),
    });
    setNotice(null);
  } // 代码块结束

  async function submitAnn() { // 函数 submitAnn：封装一段可复用的处理逻辑
    if (!annForm.title.trim()) { setNotice(tr(locale, '请填写公告标题', 'Title is required')); return; } // 条件分支：按判断结果选择后续处理路径
    setBusy(true); setNotice(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const payload: AnnouncementUpsertPayload = { // 常量 payload：保存固定配置或一次性派生值
        title: annForm.title.trim(),
        body: annForm.body.trim(),
        level: annForm.level,
        status: annForm.status,
        pinned: annForm.pinned,
        starts_at: isoOrNull(annForm.starts_at),
        ends_at: isoOrNull(annForm.ends_at),
      }; // 代码块结束
      if (editingAnn) { // 条件分支：按判断结果选择后续处理路径
        await api.content.updateAnnouncement(editingAnn, payload); // 异步等待：挂起至 Promise 落定后再继续
      } else { // 代码块结束
        await api.content.createAnnouncement(payload); // 异步等待：挂起至 Promise 落定后再继续
      } // 代码块结束
      setAnnForm(EMPTY_ANN); setEditingAnn(null);
      await Promise.all([loadManage()]); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '公告已保存', 'Announcement saved'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  async function removeAnn(id: string) { // 函数 removeAnn：封装一段可复用的处理逻辑
    if (!window.confirm(tr(locale, '确认删除该公告？删除后不可恢复。', 'Delete this announcement? This cannot be undone.'))) return; // 复用前台既有 confirm 口径，二次确认后再落删除
    setBusy(true);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.content.deleteAnnouncement(id); // 异步等待：挂起至 Promise 落定后再继续
      await loadManage(); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '公告已删除', 'Announcement deleted'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  // ===== 更新日志管理 =====

  function startEditCl(item: ChangelogItem) { // 函数 startEditCl：封装一段可复用的处理逻辑
    setEditingCl(item.id);
    setClForm({
      version: item.version,
      title: item.title,
      body: item.body ?? '',
      changes: (item.changes ?? []).join('\n'),
      published_at: fmtDate(item.published_at),
      status: item.status ?? 'draft',
    });
    setNotice(null);
  } // 代码块结束

  async function submitCl() { // 函数 submitCl：封装一段可复用的处理逻辑
    if (!clForm.version.trim() || !clForm.title.trim()) { // 条件分支：按判断结果选择后续处理路径
      setNotice(tr(locale, '请填写版本号与标题', 'Version and title are required'));
      return; // 返回当前函数的处理结果
    } // 代码块结束
    setBusy(true); setNotice(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const changes = clForm.changes.split(/[\n,，]+/).map((line) => line.trim()).filter(Boolean); // 常量 changes：保存固定配置或一次性派生值
      const payload: ChangelogUpsertPayload = { // 常量 payload：保存固定配置或一次性派生值
        version: clForm.version.trim(),
        title: clForm.title.trim(),
        body: clForm.body.trim(),
        changes,
        published_at: isoOrNull(clForm.published_at),
        status: clForm.status,
      }; // 代码块结束
      if (editingCl) { // 条件分支：按判断结果选择后续处理路径
        await api.content.updateChangelog(editingCl, payload); // 异步等待：挂起至 Promise 落定后再继续
      } else { // 代码块结束
        await api.content.createChangelog(payload); // 异步等待：挂起至 Promise 落定后再继续
      } // 代码块结束
      setClForm(EMPTY_CL); setEditingCl(null);
      await loadManage(); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '更新日志已保存', 'Changelog saved'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  async function removeCl(id: string) { // 函数 removeCl：封装一段可复用的处理逻辑
    if (!window.confirm(tr(locale, '确认删除该更新日志？删除后不可恢复。', 'Delete this changelog entry? This cannot be undone.'))) return; // 二次确认后再落删除
    setBusy(true);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.content.deleteChangelog(id); // 异步等待：挂起至 Promise 落定后再继续
      await loadManage(); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '更新日志已删除', 'Changelog deleted'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  // ===== 推广计划管理 =====

  function startEditPromo(item: PromotionItem) { // 函数 startEditPromo：封装一段可复用的处理逻辑
    setEditingPromo(item.id);
    setPromoForm({
      name: item.name,
      summary: item.summary ?? '',
      target_url: item.target_url ?? '',
      code: item.code ?? '',
      starts_at: fmtDate(item.starts_at),
      ends_at: fmtDate(item.ends_at),
      status: item.status as PromoForm['status'],
      budget_cents: String(item.budget_cents ?? 0),
    });
    setNotice(null);
  } // 代码块结束

  async function submitPromo() { // 函数 submitPromo：封装一段可复用的处理逻辑
    if (!promoForm.name.trim()) { setNotice(tr(locale, '请填写计划名称', 'Name is required')); return; } // 条件分支：按判断结果选择后续处理路径
    setBusy(true); setNotice(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const payload: PromotionUpsertPayload = { // 常量 payload：保存固定配置或一次性派生值
        name: promoForm.name.trim(),
        summary: promoForm.summary.trim(),
        target_url: promoForm.target_url.trim(),
        code: promoForm.code.trim() ? promoForm.code.trim() : null,
        starts_at: isoOrNull(promoForm.starts_at),
        ends_at: isoOrNull(promoForm.ends_at),
        status: promoForm.status,
        budget_cents: Math.max(0, Number(promoForm.budget_cents) || 0),
      }; // 代码块结束
      if (editingPromo) { // 条件分支：按判断结果选择后续处理路径
        await api.content.updatePromotion(editingPromo, payload); // 异步等待：挂起至 Promise 落定后再继续
      } else { // 代码块结束
        await api.content.createPromotion(payload); // 异步等待：挂起至 Promise 落定后再继续
      } // 代码块结束
      setPromoForm(EMPTY_PROMO); setEditingPromo(null);
      await loadManage(); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '推广计划已保存', 'Promotion saved'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  async function removePromo(id: string) { // 函数 removePromo：封装一段可复用的处理逻辑
    if (!window.confirm(tr(locale, '确认删除该推广计划？删除后不可恢复。', 'Delete this promotion? This cannot be undone.'))) return; // 二次确认后再落删除
    setBusy(true);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.content.deletePromotion(id); // 异步等待：挂起至 Promise 落定后再继续
      await loadManage(); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '推广计划已删除', 'Promotion deleted'));
    } catch (err) {
      setNotice(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  const sortedAnnouncements = sortByVersionDesc(announcements, (item) => `${item.title} ${item.body ?? ''}`, (item) => item.published_at ?? item.starts_at ?? ''); // 公告：标题 / 正文中的版本号倒序
  const sortedChangelog = sortByVersionDesc(changelog, (item) => item.version, (item) => item.published_at ?? ''); // 更新日志：版本号倒序
  const sortedPromotions = sortByVersionDesc(promotions, (item) => `${item.name} ${item.summary ?? ''} ${item.target_url ?? ''}`, (item) => item.starts_at ?? ''); // 推广计划：名称 / 简介中的版本号倒序，无版本号按起始时间倒序

  const adminTabs: Array<{ key: ContentTab; label: string; count: number }> = [ // 可管理的三个栏目（内容流由论坛 / 圈子自身维护，不在此编辑）
    { key: 'announcements', label: tr(locale, '公告', 'Announcements'), count: annTotal },
    { key: 'changelog', label: tr(locale, '更新日志', 'Changelog'), count: clTotal },
    { key: 'promotions', label: tr(locale, '推广计划', 'Promotions'), count: sortedPromotions.length },
  ]; // 管理页签集合
  const tabs: Array<{ key: ContentTab; label: string; count: number }> = [ // 公开页签：末尾追加原 /news 的社区动态
    ...adminTabs,
    { key: 'feed', label: tr(locale, '社区动态', 'Community feed'), count: feedTotal },
  ]; // 公开页签集合

  /** 打开资讯条目独立详情页：地址栏变为 /community/news/<kind>/<id>，可分享、可刷新。 */
  function openItem(kind: 'announcement' | 'changelog' | 'feed', id: string): void {
    navigatePath(pathOf('community', `news/${kind}/${encodeURIComponent(id)}`)); // 进入详情深链接
  } // openItem 结束

  return ( // 返回当前函数的处理结果
    <div className="content-hub">{/* 社区公告动态页签容器 */}
      <header className="page-head">{/* 执行当前业务步骤 */}
        <h2>{tr(locale, '公告与动态', 'News & Updates')}</h2>
        <p className="muted">{tr(locale, '产品公告、版本更新、推广计划与全站动态统一收录于此；公告 / 更新日志 / 推广计划按版本号倒序，无版本号的条目排在最后，社区动态按发布时间倒序。', 'Announcements, release notes, promotions and the community feed in one place. The first three tabs are sorted by version, newest first; the feed is sorted by publish time.')}</p>
      </header>

      <nav className="community-chips content-tabs">{/* 执行当前业务步骤 */}
        {tabs.map((item) => (
          <button
            key={item.key}
            type="button" // 赋值：更新变量 type 的取值
            className={tab === item.key ? 'is-active' : ''}
            onClick={() => setTab(item.key)}
          >
            {item.label} <em>{item.count}</em>
          </button>
        ))}
      </nav>

      {/* 栏目级错误态：当前栏目接口失败时显式错误条 + 局部重试，不再静默回落空数组 */}
      {loaded && colErrors[tab] && (
        <section className="panel" role="status">
          <div className="asset-error error-row">
            <span>{tr(locale, '本栏目内容加载失败。', 'Failed to load this section.')}</span>
            <button type="button" className="btn ghost small" onClick={() => void reloadColumn(tab)}>{tr(locale, '重试', 'Retry')}</button>
          </div>
        </section>
      )}

      {/* 翻页错误态：加载更多失败时独立提示，已渲染清单保留；重试重跑当前栏目下一页 */}
      {loaded && moreError && !colErrors[tab] && (
        <section className="panel" role="status">
          <div className="asset-error error-row">
            <span>{moreError}</span>
            <button type="button" className="btn ghost small" onClick={() => void loadMore(tab)}>{tr(locale, '重试', 'Retry')}</button>
          </div>
        </section>
      )}

      {!loaded ? (
        <ListSkeleton count={4} variant="row" /> // 首屏行骨架：各栏目加载完成原位替换
      ) : tab === 'announcements' && sortedAnnouncements.length === 0 ? (
        <EmptyState kind="post" title={tr(locale, '暂无公告', 'No announcements')} />
      ) : tab === 'changelog' && sortedChangelog.length === 0 ? (
        <EmptyState kind="post" title={tr(locale, '暂无更新日志', 'No changelog entries')} />
      ) : tab === 'promotions' && sortedPromotions.length === 0 ? (
        <EmptyState kind="post" title={tr(locale, '暂无推广计划', 'No active promotions')} />
      ) : tab === 'feed' && feed.length === 0 ? (
        <EmptyState kind="post" title={tr(locale, '暂无社区动态', 'No community activity yet')} />
      ) : null}

      {tab === 'announcements' && sortedAnnouncements.length > 0 && (
        <ul className="plain-list announcement-list">{/* 执行当前业务步骤 */}
          {sortedAnnouncements.map((item) => (
            <li
              className="panel announcement-row is-link"
              key={item.id}
              role="link"
              tabIndex={0}
              onClick={() => openItem('announcement', item.id)}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openItem('announcement', item.id); } }}
            >
              <div className="panel-head">{/* 执行当前业务步骤 */}
                <h3>{item.title}</h3>
                {item.pinned ? <span className="deploy-badge">{tr(locale, '置顶', 'Pinned')}</span> : null}
              </div>
              <p className="muted">{item.body}</p>
              {item.published_at ? <span className="muted">{fmtDate(item.published_at)}</span> : null}
            </li>
          ))}
        </ul>
      )}

      {tab === 'announcements' && announcements.length > 0 && announcements.length < annTotal && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}>
          <button type="button" className="btn ghost" disabled={moreBusy} onClick={() => void loadMore('announcements')}>
            {moreBusy ? tr(locale, '加载中…', 'Loading…') : tr(locale, '加载更多', 'Load more')}
          </button>
        </div>
      )}

      {tab === 'changelog' && sortedChangelog.length > 0 && (
        <ol className="changelog-timeline">{/* 执行当前业务步骤 */}
          {sortedChangelog.map((item) => {
            return (
              <li
                className="changelog-entry is-link"
                key={item.id}
                role="link"
                tabIndex={0}
                onClick={() => openItem('changelog', item.id)}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openItem('changelog', item.id); } }}
              >
                <div className="changelog-version">{/* 执行当前业务步骤 */}
                  <span className="deploy-badge">{item.version}</span>
                  {item.published_at ? <span className="muted">{fmtDate(item.published_at)}</span> : null}
                </div>
                <h3>{item.title}</h3>
                <p className="muted">{item.body}</p>
              </li>
            );
          })}
        </ol>
      )}

      {tab === 'changelog' && changelog.length > 0 && changelog.length < clTotal && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}>
          <button type="button" className="btn ghost" disabled={moreBusy} onClick={() => void loadMore('changelog')}>
            {moreBusy ? tr(locale, '加载中…', 'Loading…') : tr(locale, '加载更多', 'Load more')}
          </button>
        </div>
      )}

      {tab === 'feed' && feed.length > 0 && (
        <ul className="plain-list announcement-list">{/* 原 /news 的全站内容流：论坛主题 / 圈子动态 / 圈内公告 */}
          {feed.map((item) => (
            <li
              className="panel announcement-row is-link"
              key={item.id}
              role="link"
              tabIndex={0}
              onClick={() => openItem('feed', item.id)}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openItem('feed', item.id); } }}
            >{/* 单条动态 */}
              <div className="panel-head">{/* 标题行 */}
                <h3>{item.title}</h3>
                <span className="deploy-badge">{feedSourceLabel(locale, item.source)}</span>{/* 来源徽标 */}
              </div>
              <p className="muted">{item.summary || item.body}</p>{/* 摘要优先，无摘要回落正文 */}
              <span className="muted">{fmtDate(item.created_at)}</span>{/* 发布日期 */}
            </li>
          ))}
        </ul>
      )}

      {tab === 'feed' && feed.length > 0 && feed.length < feedTotal && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}>
          <button type="button" className="btn ghost" disabled={moreBusy} onClick={() => void loadMore('feed')}>
            {moreBusy ? tr(locale, '加载中…', 'Loading…') : tr(locale, '加载更多', 'Load more')}
          </button>
        </div>
      )}

      {tab === 'promotions' && sortedPromotions.length > 0 && (
        <div className="commerce-grid promotions-grid">{/* 执行当前业务步骤 */}
          {sortedPromotions.map((item) => (
            <a className="panel promotion-card" key={item.id} href={item.target_url || undefined}>{/* 执行当前业务步骤 */}
              <div className="panel-head">{/* 执行当前业务步骤 */}
                <h3>{item.name}</h3>
                <span className="deploy-badge muted">{promoStatusText(locale, item.status)}</span>
              </div>
              <p className="muted">{item.summary}</p>
              <span className="muted">{/* 执行当前业务步骤 */}
                {fmtDate(item.starts_at)}{item.ends_at ? ` ~ ${fmtDate(item.ends_at)}` : ''}
              </span>
            </a>
          ))}
        </div>
      )}

      {/* 管理端：会话态且管理清单可访问才展示；401 / 403 / 离线静默隐藏，普通用户不可见 */}
      {hasSession && adminAllowed && (
        <section className="panel content-admin">{/* 执行当前业务步骤 */}
          <button
            type="button" // 赋值：更新变量 type 的取值
            className="btn ghost"
            onClick={() => { setManageOpen((v) => !v); void loadManage(); }}
          >
            {tr(locale, '管理内容', 'Manage content')}
          </button>
          {manageOpen && (
            <>{/* 执行当前业务步骤 */}
              {notice && <p className={notice.includes('权限') || notice.includes('失败') || notice.includes('Error') ? 'error' : 'notice'}>{notice}</p>}
              <nav className="community-chips content-admin-tabs">{/* 执行当前业务步骤 */}
                {adminTabs.map((item) => (
                  <button
                    key={item.key}
                    type="button" // 赋值：更新变量 type 的取值
                    className={adminTab === item.key ? 'is-active' : ''}
                    onClick={() => setAdminTab(item.key)}
                  >
                    {item.label}
                  </button>
                ))}
              </nav>

              {/* 公告管理 */}
              {adminTab === 'announcements' && (
                <div className="content-admin-pane">{/* 执行当前业务步骤 */}
                  <div className="tool-form">{/* 执行当前业务步骤 */}
                    <input value={annForm.title} placeholder={tr(locale, '标题（必填）', 'Title (required)')} onChange={(e) => setAnnForm({ ...annForm, title: e.target.value })} />
                    <textarea value={annForm.body} rows={3} placeholder={tr(locale, '正文', 'Body')} onChange={(e) => setAnnForm({ ...annForm, body: e.target.value })} />
                    <select value={annForm.level} onChange={(e) => setAnnForm({ ...annForm, level: e.target.value as AnnForm['level'] })}>{/* 执行当前业务步骤 */}
                      <option value="info">info</option><option value="warning">warning</option><option value="success">success</option><option value="danger">danger</option>
                    </select>
                    <select value={annForm.status} onChange={(e) => setAnnForm({ ...annForm, status: e.target.value as AnnForm['status'] })}>{/* 执行当前业务步骤 */}
                      <option value="draft">{tr(locale, '草稿', 'Draft')}</option>
                      <option value="published">{tr(locale, '已发布', 'Published')}</option>
                      <option value="archived">{tr(locale, '归档', 'Archived')}</option>
                    </select>
                    <label className="hint"><input type="checkbox" checked={annForm.pinned} onChange={(e) => setAnnForm({ ...annForm, pinned: e.target.checked })} /> {tr(locale, '置顶', 'Pinned')}</label>
                    <input type="date" value={annForm.starts_at} onChange={(e) => setAnnForm({ ...annForm, starts_at: e.target.value })} />
                    <input type="date" value={annForm.ends_at} onChange={(e) => setAnnForm({ ...annForm, ends_at: e.target.value })} />
                    <div className="row">{/* 执行当前业务步骤 */}
                      <button type="button" className="btn primary" disabled={busy} onClick={() => void submitAnn()}>{/* 执行当前业务步骤 */}
                        {editingAnn ? tr(locale, '保存修改', 'Save') : tr(locale, '新建公告', 'Create')}
                      </button>
                      {editingAnn ? <button type="button" className="btn ghost" onClick={() => { setAnnForm(EMPTY_ANN); setEditingAnn(null); }}>{tr(locale, '取消编辑', 'Cancel')}</button> : null}
                    </div>
                  </div>
                  {manageAnn.length > 0 && (
                    <ul className="plain-list tool-manage-list">{/* 执行当前业务步骤 */}
                      {manageAnn.map((item) => (
                        <li className="deploy-row" key={item.id}>{/* 执行当前业务步骤 */}
                          <span>{item.title}</span>
                          <span className="deploy-badge muted">{item.status ?? '—'}</span>
                          <button type="button" className="btn ghost small" onClick={() => startEditAnn(item)}>{tr(locale, '编辑', 'Edit')}</button>
                          <button type="button" className="btn ghost small" disabled={busy} onClick={() => void removeAnn(item.id)}>{tr(locale, '删除', 'Delete')}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* 更新日志管理 */}
              {adminTab === 'changelog' && (
                <div className="content-admin-pane">{/* 执行当前业务步骤 */}
                  <div className="tool-form">{/* 执行当前业务步骤 */}
                    <input value={clForm.version} placeholder={tr(locale, '版本号，如 0.0.9', 'Version, e.g. 0.0.9')} onChange={(e) => setClForm({ ...clForm, version: e.target.value })} />
                    <input value={clForm.title} placeholder={tr(locale, '标题（必填）', 'Title (required)')} onChange={(e) => setClForm({ ...clForm, title: e.target.value })} />
                    <textarea value={clForm.body} rows={3} placeholder={tr(locale, '正文', 'Body')} onChange={(e) => setClForm({ ...clForm, body: e.target.value })} />
                    <textarea value={clForm.changes} rows={3} placeholder={tr(locale, '变更清单（每行一条）', 'Changes (one per line)')} onChange={(e) => setClForm({ ...clForm, changes: e.target.value })} />
                    <input type="date" value={clForm.published_at} onChange={(e) => setClForm({ ...clForm, published_at: e.target.value })} />
                    <select value={clForm.status} onChange={(e) => setClForm({ ...clForm, status: e.target.value as ClForm['status'] })}>{/* 执行当前业务步骤 */}
                      <option value="draft">{tr(locale, '草稿', 'Draft')}</option>
                      <option value="published">{tr(locale, '已发布', 'Published')}</option>
                      <option value="archived">{tr(locale, '归档', 'Archived')}</option>
                    </select>
                    <div className="row">{/* 执行当前业务步骤 */}
                      <button type="button" className="btn primary" disabled={busy} onClick={() => void submitCl()}>{/* 执行当前业务步骤 */}
                        {editingCl ? tr(locale, '保存修改', 'Save') : tr(locale, '新建日志', 'Create')}
                      </button>
                      {editingCl ? <button type="button" className="btn ghost" onClick={() => { setClForm(EMPTY_CL); setEditingCl(null); }}>{tr(locale, '取消编辑', 'Cancel')}</button> : null}
                    </div>
                  </div>
                  {manageCl.length > 0 && (
                    <ul className="plain-list tool-manage-list">{/* 执行当前业务步骤 */}
                      {manageCl.map((item) => (
                        <li className="deploy-row" key={item.id}>{/* 执行当前业务步骤 */}
                          <span>{item.version} · {item.title}</span>
                          <span className="deploy-badge muted">{item.status ?? '—'}</span>
                          <button type="button" className="btn ghost small" onClick={() => startEditCl(item)}>{tr(locale, '编辑', 'Edit')}</button>
                          <button type="button" className="btn ghost small" disabled={busy} onClick={() => void removeCl(item.id)}>{tr(locale, '删除', 'Delete')}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* 推广计划管理 */}
              {adminTab === 'promotions' && (
                <div className="content-admin-pane">{/* 执行当前业务步骤 */}
                  <div className="tool-form">{/* 执行当前业务步骤 */}
                    <input value={promoForm.name} placeholder={tr(locale, '计划名称（必填）', 'Name (required)')} onChange={(e) => setPromoForm({ ...promoForm, name: e.target.value })} />
                    <input value={promoForm.summary} placeholder={tr(locale, '摘要', 'Summary')} onChange={(e) => setPromoForm({ ...promoForm, summary: e.target.value })} />
                    <input value={promoForm.target_url} placeholder={tr(locale, '落地页 URL', 'Target URL')} onChange={(e) => setPromoForm({ ...promoForm, target_url: e.target.value })} />
                    <input value={promoForm.code} placeholder={tr(locale, '推广码（可选）', 'Promo code (optional)')} onChange={(e) => setPromoForm({ ...promoForm, code: e.target.value })} />
                    <input type="date" value={promoForm.starts_at} onChange={(e) => setPromoForm({ ...promoForm, starts_at: e.target.value })} />
                    <input type="date" value={promoForm.ends_at} onChange={(e) => setPromoForm({ ...promoForm, ends_at: e.target.value })} />
                    <select value={promoForm.status} onChange={(e) => setPromoForm({ ...promoForm, status: e.target.value as PromoForm['status'] })}>{/* 执行当前业务步骤 */}
                      <option value="draft">{tr(locale, '草稿', 'Draft')}</option>
                      <option value="active">{tr(locale, '进行中', 'Active')}</option>
                      <option value="paused">{tr(locale, '已暂停', 'Paused')}</option>
                      <option value="archived">{tr(locale, '归档', 'Archived')}</option>
                    </select>
                    <input value={promoForm.budget_cents} inputMode="numeric" placeholder={tr(locale, '预算（分）', 'Budget (minor cents)')} onChange={(e) => setPromoForm({ ...promoForm, budget_cents: e.target.value })} />
                    <div className="row">{/* 执行当前业务步骤 */}
                      <button type="button" className="btn primary" disabled={busy} onClick={() => void submitPromo()}>{/* 执行当前业务步骤 */}
                        {editingPromo ? tr(locale, '保存修改', 'Save') : tr(locale, '新建推广', 'Create')}
                      </button>
                      {editingPromo ? <button type="button" className="btn ghost" onClick={() => { setPromoForm(EMPTY_PROMO); setEditingPromo(null); }}>{tr(locale, '取消编辑', 'Cancel')}</button> : null}
                    </div>
                  </div>
                  {managePromo.length > 0 && (
                    <ul className="plain-list tool-manage-list">{/* 执行当前业务步骤 */}
                      {managePromo.map((item) => (
                        <li className="deploy-row" key={item.id}>{/* 执行当前业务步骤 */}
                          <span>{item.name}</span>
                          <span className="deploy-badge muted">{item.status}</span>
                          <button type="button" className="btn ghost small" onClick={() => startEditPromo(item)}>{tr(locale, '编辑', 'Edit')}</button>
                          <button type="button" className="btn ghost small" disabled={busy} onClick={() => void removePromo(item.id)}>{tr(locale, '删除', 'Delete')}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* 已登录但三套管理清单全部失败：显式提示无权限 / 不可用，不再静默隐藏 */}
      {hasSession && !adminAllowed && manageFailed && (
        <section className="panel" role="status">
          <p className="muted">{tr(locale, '当前账号无内容管理权限，或管理接口暂不可用。', 'You do not have content management permission, or the admin API is unavailable.')}</p>
        </section>
      )}
    </div>
  ); // 执行当前业务步骤
} // 代码块结束
