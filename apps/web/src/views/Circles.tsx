/**
 * 圈子（circle）视图：成员制社群的列表 / 详情 / 加入退出 / 圈主审核与发动态公告。
 *
 * 概念边界：圈子以「人 / 兴趣 / 组织」为中心，是成员制社群；与论坛板块 board（内容分区）
 * 是两个独立概念，本视图只调用 /circles/* 契约，不读取板块接口。
 */

import { useCallback, useEffect, useState } from 'react'; // 状态与副作用
import type { Locale } from '@mim/i18n'; // 语言类型
import { api, errorText } from '../api'; // 接口客户端与错误文案翻译
import type { CircleMember, CircleNotice, CirclePost, CircleSummary } from '../api'; // 圈子域类型
import { EmptyState } from '../empty-state'; // 空态共享组件：插图 + 标题 + 说明
import { ListSkeleton } from '../components/list-skeleton'; // 列表骨架统一组件
import { usePathSegments } from '../router'; // 多段深链接解析：/circles/:slug 直达详情
import { // 创建圈子表单行内校验纯函数，口径与后端 createCircleSchema 对齐
  validateCircleCategory,
  validateCircleIntro,
  validateCircleName,
  validateCircleSlug,
} from '../lib/circle-form-validators.js';

interface Props { // 视图参数
  locale: Locale; // 当前界面语言
  hasSession?: boolean; // 是否已有登录会话；未登录时写操作静默引导
  onRequireLogin?: () => void; // 未登录点写操作时的登录引导（由 App 负责跳转并保留回跳）
} // 代码块结束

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

/** 创建圈子表单草稿。 */
interface CircleForm {
  slug: string;
  name: string;
  intro: string;
  category: string;
  visibility: 'public' | 'private';
  join_mode: 'open' | 'approve' | 'invite';
  member_limit: string;
} // 代码块结束

const EMPTY_FORM: CircleForm = { // 常量 EMPTY_FORM：保存固定配置或一次性派生值
  slug: '',
  name: '',
  intro: '',
  category: '',
  visibility: 'public',
  join_mode: 'open',
  member_limit: '0',
}; // 代码块结束

/** 可见性 / 加入方式中文标签。 */
function visibilityLabel(locale: Locale, value: CircleSummary['visibility']): string {
  return value === 'private' ? tr(locale, '私密', 'Private') : tr(locale, '公开', 'Public'); // 返回当前函数的处理结果
} // 代码块结束

function joinModeLabel(locale: Locale, value: CircleSummary['join_mode']): string { // 函数 joinModeLabel：封装一段可复用的处理逻辑
  if (value === 'approve') return tr(locale, '审核加入', 'Approval'); // 条件分支：按判断结果选择后续处理路径
  if (value === 'invite') return tr(locale, '邀请加入', 'Invite only'); // 条件分支：按判断结果选择后续处理路径
  return tr(locale, '自由加入', 'Open'); // 返回当前函数的处理结果
} // 代码块结束

export function Circles({ locale, hasSession = false, onRequireLogin }: Props) { // 导出函数 Circles：对外暴露的调用入口
  const [items, setItems] = useState<CircleSummary[]>([]); // 圈子清单
  const [detail, setDetail] = useState<CircleSummary | null>(null); // 当前圈子详情
  const [posts, setPosts] = useState<CirclePost[]>([]); // 圈内动态
  const [notices, setNotices] = useState<CircleNotice[]>([]); // 圈内公告
  const [members, setMembers] = useState<CircleMember[]>([]); // 正式成员
  const [pending, setPending] = useState<CircleMember[]>([]); // 待审成员（owner / admin 可见）
  const [loading, setLoading] = useState(true); // 首屏加载态
  const [error, setError] = useState<string | null>(null); // 页面错误
  const [busy, setBusy] = useState(false); // 提交忙碌态
  const [notice, setNotice] = useState<string | null>(null); // 成功提示
  const [inviteCode, setInviteCode] = useState(''); // invite 模式加入码
  const [postBody, setPostBody] = useState(''); // 动态草稿
  const [noticeBody, setNoticeBody] = useState(''); // 公告草稿
  const [createOpen, setCreateOpen] = useState(false); // 创建面板展开态
  const [form, setForm] = useState<CircleForm>(EMPTY_FORM); // 创建表单草稿
  const [keyword, setKeyword] = useState(''); // 关键词筛选草稿（名称 / 简介）
  const [category, setCategory] = useState(''); // 分类筛选；空串表示全部分类
  const [catalog, setCatalog] = useState<CircleSummary[]>([]); // 最近一次未筛选清单：分类候选去重来源，不另建词表
  const [page, setPage] = useState(1); // 清单当前页：后端按 page/limit 分页，首屏第 1 页
  const [total, setTotal] = useState(0); // 清单总数：用于判断是否还有下一页
  const [loadingMore, setLoadingMore] = useState(false); // 加载更多中间态：防重复点击
  const [postsLoading, setPostsLoading] = useState(false); // 圈内动态子流首读骨架
  const [noticesLoading, setNoticesLoading] = useState(false); // 圈内公告子流首读骨架
  const [membersLoading, setMembersLoading] = useState(false); // 成员名单子流首读骨架
  const [formErrors, setFormErrors] = useState<{ slug?: string; name?: string; intro?: string; category?: string }>({}); // 创建表单行内字段错误位
  const segments = usePathSegments(); // 多段路径：/circles/:slug 直达圈子详情

  /** 拉取公开圈子清单第 1 页；关键词 / 分类透传后端既有参数；失败保留空态并记录错误。 */
  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    setPage(1); // 筛选变化时回到第 1 页
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const data = await api.circles.list({ keyword: keyword.trim() || undefined, category: category || undefined, page: 1, limit: 20 }); // 空参不下发，保持请求干净
      setItems(data.items);
      setTotal(data.total);
      if (!keyword.trim() && !category) setCatalog(data.items); // 未筛选时全量清单作为分类候选源
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setLoading(false);
    } // 代码块结束
  }, [locale, keyword, category]);

  useEffect(() => { void loadList(); }, [loadList]);

  /** 加载更多：在既有 page/limit 契约内追加下一页，去重后合并，不新增后端参数。 */
  async function loadMore(): Promise<void> {
    if (loadingMore || items.length >= total) return; // 防重复且无下一页时不请求
    setLoadingMore(true);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const next = page + 1; // 下一页页码
      const data = await api.circles.list({ keyword: keyword.trim() || undefined, category: category || undefined, page: next, limit: 20 });
      setItems((prev) => { // 按 slug 去重追加
        const seen = new Set(prev.map((circle) => circle.slug)); // 已有主键
        return [...prev, ...data.items.filter((circle) => !seen.has(circle.slug))]; // 合并新页
      });
      setPage(next);
      setTotal(data.total);
    } catch (err) {
      setError(errorText(locale, err)); // 失败保留当前清单，不整页刷新
    } finally {
      setLoadingMore(false);
    } // 代码块结束
  }

  /** 深链接直达：地址栏带 /circles/:slug 时挂载后自动打开对应圈子详情 */
  useEffect(() => {
    const slug = segments[1]; // 第二段为圈子标识
    if (slug && !detail) void openDetail(slug); // 未在详情态时按标识拉取详情
  }, [segments, detail]); // 路径或详情态变化时复核

  /** 分类候选：从清单结果去重得到，过滤空值，不新增前端词表 */
  const categoryOptions = Array.from(new Set(catalog.map((circle) => circle.category).filter((value): value is string => Boolean(value)))); // 去重后的分类下拉候选

  /** 重置筛选：关键词与分类清空，回到全量清单 */
  function resetFilters() { // 重置入口
    setKeyword(''); // 清空关键词
    setCategory(''); // 清空分类
  } // resetFilters 结束

  /** 拉取圈子详情与成员可见的动态 / 公告 / 名单；非成员访问私密圈时子流静默留空。 */
  async function openDetail(slug: string): Promise<void> {
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const data = await api.circles.detail(slug); // 常量 data：保存固定配置或一次性派生值
      setDetail(data.circle);
      setInviteCode('');
      setPostBody('');
      setNoticeBody('');
      // 三个子流各自独立首读骨架：动态 / 公告 / 名单互不阻塞，失败回落空态
      setPostsLoading(true);
      setNoticesLoading(true);
      setMembersLoading(true);
      const [postRes, noticeRes, memberRes] = await Promise.allSettled([ // 赋值：更新变量 const 的取值
        api.circles.posts(slug),
        api.circles.notices(slug),
        api.circles.members(slug),
      ]);
      setPostsLoading(false);
      setNoticesLoading(false);
      setMembersLoading(false);
      setPosts(postRes.status === 'fulfilled' ? postRes.value.items : []);
      setNotices(noticeRes.status === 'fulfilled' ? noticeRes.value.items : []);
      if (memberRes.status === 'fulfilled') { // 条件分支：按判断结果选择后续处理路径
        setMembers(memberRes.value.items);
        setPending(memberRes.value.pending ?? []);
      } else { // 代码块结束
        setMembers([]);
        setPending([]);
      } // 代码块结束
    } catch (err) {
      setError(errorText(locale, err));
      setDetail(null);
    } // 代码块结束
  } // 代码块结束

  /** 详情操作后回读：刷新详情、动态、公告与名单。 */
  async function refreshDetail(slug: string): Promise<void> {
    await openDetail(slug); // 异步等待：挂起至 Promise 落定后再继续
  } // 代码块结束

  /** 加入圈子：invite 模式先取邀请码；open / approve 直接提交。 */
  async function doJoin(): Promise<void> {
    if (!detail || busy) return; // 条件分支：按判断结果选择后续处理路径
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const result = await api.circles.join(detail.slug, detail.join_mode === 'invite' ? inviteCode || undefined : undefined); // 常量 result：保存固定配置或一次性派生值
      setNotice(result.status === 'pending' ? tr(locale, '已提交，等待圈主审核', 'Request submitted, pending review') : tr(locale, '已加入圈子', 'Joined'));
      await refreshDetail(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  /** 退出圈子。 */
  async function doLeave(): Promise<void> {
    if (!detail || busy) return; // 条件分支：按判断结果选择后续处理路径
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.circles.leave(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
      setNotice(tr(locale, '已退出圈子', 'Left the circle'));
      await refreshDetail(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  /** 通过 / 拒绝待审成员。 */
  async function decide(target: CircleMember, approve: boolean): Promise<void> {
    if (!detail || busy) return; // 条件分支：按判断结果选择后续处理路径
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      if (approve) await api.circles.approve(detail.slug, target.user_id); // 条件分支：按判断结果选择后续处理路径
      else await api.circles.reject(detail.slug, target.user_id); // 兜底分支：前面所有条件均不满足时执行
      setNotice(approve ? tr(locale, '已通过加入申请', 'Approved') : tr(locale, '已拒绝加入申请', 'Rejected'));
      await refreshDetail(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  /** 发圈内动态。 */
  async function submitPost(): Promise<void> {
    if (!detail || !postBody.trim() || busy) return; // 条件分支：按判断结果选择后续处理路径
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.circles.createPost(detail.slug, postBody.trim()); // 异步等待：挂起至 Promise 落定后再继续
      setPostBody('');
      await refreshDetail(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  /** 发圈内公告（owner / admin）。 */
  async function submitNotice(): Promise<void> {
    if (!detail || !noticeBody.trim() || busy) return; // 条件分支：按判断结果选择后续处理路径
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      await api.circles.createNotice(detail.slug, noticeBody.trim()); // 异步等待：挂起至 Promise 落定后再继续
      setNoticeBody('');
      await refreshDetail(detail.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  /** 创建圈子：行内字段校验通过后再提交，成功后进入新圈子详情。 */
  async function submitCreate(): Promise<void> {
    if (busy) return; // 条件分支：按判断结果选择后续处理路径
    // 逐字段校验，错误就近挂到对应输入框下方；任一不通过不发请求
    const errors = {
      slug: validateCircleSlug(form.slug, locale),
      name: validateCircleName(form.name, locale),
      intro: validateCircleIntro(form.intro, locale),
      category: validateCircleCategory(form.category, locale),
    };
    setFormErrors(errors);
    if (errors.slug || errors.name || errors.intro || errors.category) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try { // 异常捕获起点：包裹可能抛出错误的操作
      const limit = Number.parseInt(form.member_limit, 10); // 常量 limit：保存固定配置或一次性派生值
      const created = await api.circles.create({ // 常量 created：保存固定配置或一次性派生值
        slug: form.slug.trim(),
        name: form.name.trim(),
        intro: form.intro.trim(),
        category: form.category.trim() || null,
        visibility: form.visibility,
        join_mode: form.join_mode,
        member_limit: Number.isFinite(limit) && limit >= 0 ? limit : 0,
      });
      setForm(EMPTY_FORM);
      setFormErrors({}); // 清空上一轮行内错误
      setCreateOpen(false);
      await openDetail(created.circle.slug); // 异步等待：挂起至 Promise 落定后再继续
    } catch (err) {
      setError(errorText(locale, err));
    } finally {
      setBusy(false);
    } // 代码块结束
  } // 代码块结束

  const canManage = !!detail && (detail.my_role === 'owner' || detail.my_role === 'admin'); // 常量 canManage：保存固定配置或一次性派生值
  const privateRestricted = detail?.visibility === 'private' && !detail?.i_am_member; // 私密圈子：非成员不可见子流内容

  // ===== 详情视图 =====
  if (detail) {
    return ( // 返回当前函数的处理结果
      <div className="page circles-page">{/* 执行当前业务步骤 */}
        <header className="page-head">{/* 执行当前业务步骤 */}
          <button type="button" className="btn ghost small" onClick={() => { setDetail(null); void loadList(); }}>{/* 执行当前业务步骤 */}
            {tr(locale, '返回圈子清单', 'Back to circles')}
          </button>
          <h2>{detail.name}</h2>
          <p className="muted">{detail.intro || tr(locale, '暂无简介', 'No intro')}</p>
          <div className="row">{/* 执行当前业务步骤 */}
            <span className="deploy-badge">{visibilityLabel(locale, detail.visibility)}</span>
            <span className="deploy-badge">{joinModeLabel(locale, detail.join_mode)}</span>
            <span className="deploy-badge">{tr(locale, '成员', 'Members')} {detail.member_count}</span>
            {detail.category ? <span className="deploy-badge">{detail.category}</span> : null}
          </div>
        </header>

        {error && ( // 详情错误条：文案旁给局部重试入口，重新拉取当前圈子详情
          <p className="error error-row" role="status">
            <span>{error}</span>
            {detail ? <button type="button" className="btn ghost small" onClick={() => void openDetail(detail.slug)}>{tr(locale, '重试', 'Retry')}</button> : null}
          </p>
        )}
        {notice && <p className="hint" role="status">{notice}</p>}

        {/* 准入操作：未加入按加入方式展示按钮；owner 不可退出 */}
        {!detail.i_am_member && hasSession && (
          <section className="panel">{/* 执行当前业务步骤 */}
            {detail.join_mode === 'invite' && (
              <input
                type="text" // 赋值：更新变量 type 的取值
                               placeholder={tr(locale, '输入邀请码', 'Invite code')}
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
              />
            )}
            <button type="button" className="btn primary" disabled={busy} onClick={() => void doJoin()}>{/* 执行当前业务步骤 */}
              {detail.join_mode === 'approve' ? tr(locale, '申请加入', 'Request to join') : tr(locale, '加入圈子', 'Join')}
            </button>
          </section>
        )}
        {/* 匿名访客：清单与详情可读，加入是写操作，先引导登录再回跳本页 */}
        {!detail.i_am_member && !hasSession && (
          <section className="panel">{/* 执行当前业务步骤 */}
            <p className="muted">{tr(locale, '登录后可申请加入该圈子。', 'Sign in to request to join this circle.')}</p>
            <button type="button" className="btn primary" onClick={() => onRequireLogin?.()}>{/* 点击触发登录引导，不发起匿名写请求 */}
              {tr(locale, '登录后加入', 'Sign in to join')}
            </button>
          </section>
        )}
        {detail.i_am_member && detail.my_role !== 'owner' && (
          <section className="panel">{/* 执行当前业务步骤 */}
            <button type="button" className="btn ghost" disabled={busy} onClick={() => void doLeave()}>{/* 执行当前业务步骤 */}
              {tr(locale, '退出圈子', 'Leave')}
            </button>
          </section>
        )}

        {/* 待审名单：仅 owner / admin */}
        {canManage && pending.length > 0 && (
          <section className="panel">{/* 执行当前业务步骤 */}
            <div className="panel-head"><h3>{tr(locale, '待审核', 'Pending review')}</h3></div>
            <ul className="plain-list">{/* 执行当前业务步骤 */}
              {pending.map((member) => (
                <li className="deploy-row" key={member.user_id}>{/* 执行当前业务步骤 */}
                  <span>{member.name || member.member_no || member.user_id.slice(0, 8)}</span>
                  <div className="row">{/* 执行当前业务步骤 */}
                    <button type="button" className="btn primary small" disabled={busy} onClick={() => void decide(member, true)}>{/* 执行当前业务步骤 */}
                      {tr(locale, '通过', 'Approve')}
                    </button>
                    <button type="button" className="btn ghost small" disabled={busy} onClick={() => void decide(member, false)}>{/* 执行当前业务步骤 */}
                      {tr(locale, '拒绝', 'Reject')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 圈内公告 */}
        <section className="panel">{/* 执行当前业务步骤 */}
          <div className="panel-head"><h3>{tr(locale, '圈内公告', 'Notices')}</h3></div>
          {noticesLoading ? ( // 子流首读骨架：与名单 / 动态各自独立，不互相等待
            <ListSkeleton count={2} variant="row" />
          ) : notices.length === 0 ? (
            <p className="muted">{privateRestricted ? tr(locale, '仅成员可见该圈子公告。', 'Only members can see notices in this circle.') : tr(locale, '暂无公告', 'No notices yet')}</p>
          ) : (
            <ul className="plain-list">{/* 执行当前业务步骤 */}
              {notices.map((item) => (
                <li className="deploy-row" key={item.id}>{/* 执行当前业务步骤 */}
                  <span>{item.body}</span>
                  <span className="muted">{item.author_name ?? ''} · {fmtDate(item.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <div className="tool-form">{/* 执行当前业务步骤 */}
              <textarea className="input" rows={2} placeholder={tr(locale, '发布公告…', 'Post a notice…')} value={noticeBody} onChange={(e) => setNoticeBody(e.target.value)} />
              <button type="button" className="btn primary" disabled={busy || !noticeBody.trim()} onClick={() => void submitNotice()}>{/* 执行当前业务步骤 */}
                {tr(locale, '发布公告', 'Post notice')}
              </button>
            </div>
          )}
        </section>

        {/* 圈内动态 */}
        <section className="panel">{/* 执行当前业务步骤 */}
          <div className="panel-head"><h3>{tr(locale, '圈内动态', 'Circle posts')}</h3></div>
          {postsLoading ? ( // 子流首读骨架
            <ListSkeleton count={3} variant="row" />
          ) : posts.length === 0 ? (
            <p className="muted">{privateRestricted ? tr(locale, '仅成员可见该圈子动态。', 'Only members can see posts in this circle.') : tr(locale, '暂无动态', 'No posts yet')}</p>
          ) : (
            <ul className="plain-list">{/* 执行当前业务步骤 */}
              {posts.map((item) => (
                <li className="deploy-row" key={item.id}>{/* 执行当前业务步骤 */}
                  <span>{item.body}</span>
                  <span className="muted">{item.author_name ?? ''} · {fmtDate(item.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
          {detail.i_am_member && (
            <div className="tool-form">{/* 执行当前业务步骤 */}
              <textarea className="input" rows={2} placeholder={tr(locale, '分享圈内动态…', 'Share an update…')} value={postBody} onChange={(e) => setPostBody(e.target.value)} />
              <button type="button" className="btn primary" disabled={busy || !postBody.trim()} onClick={() => void submitPost()}>{/* 执行当前业务步骤 */}
                {tr(locale, '发布动态', 'Post')}
              </button>
            </div>
          )}
        </section>

        {/* 成员名单 */}
        <section className="panel">{/* 执行当前业务步骤 */}
          <div className="panel-head"><h3>{tr(locale, '成员名单', 'Members')}</h3></div>
          {membersLoading ? ( // 子流首读骨架
            <ListSkeleton count={4} variant="row" />
          ) : members.length === 0 ? (
            <p className="muted">{privateRestricted ? tr(locale, '仅成员可见该圈子成员名单。', 'Only members can see the member list.') : tr(locale, '暂无成员', 'No members yet')}</p>
          ) : (
            <ul className="plain-list">{/* 执行当前业务步骤 */}
              {members.map((member) => (
                <li className="deploy-row" key={member.user_id}>{/* 执行当前业务步骤 */}
                  <span>{member.name || member.member_no || member.user_id.slice(0, 8)}</span>
                  <span className="muted">{member.role === 'owner' ? tr(locale, '圈主', 'Owner') : member.role === 'admin' ? tr(locale, '管理员', 'Admin') : tr(locale, '成员', 'Member')}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    ); // 执行当前业务步骤
  } // 代码块结束

  // ===== 列表视图 =====
  return (
    <div className="page circles-page">{/* 执行当前业务步骤 */}
      <header className="page-head">{/* 执行当前业务步骤 */}
        <h2>{tr(locale, '圈子', 'Circles')}</h2>
        <p className="muted">{tr(locale, '以人、兴趣或组织为中心的成员制社群，区别于论坛板块。', 'Member communities centered on people, interests or organizations — distinct from forum boards.')}</p>
      </header>

      {error && ( // 清单错误条：重试回到 loadList 重拉一次，不整页刷新
        <p className="error error-row" role="status">
          <span>{error}</span>
          <button type="button" className="btn ghost small" onClick={() => void loadList()}>{tr(locale, '重试', 'Retry')}</button>
        </p>
      )}
      {notice && <p className="hint" role="status">{notice}</p>}

      {/* 发现筛选条：关键词 + 分类下拉（候选来自清单结果去重），变更即刷新，重置恢复全量；匿名可读不受影响 */}
      <section className="panel">{/* 筛选条容器 */}
        <div className="tool-form">{/* 表单行：输入框 + 下拉 + 重置 */}
          <input
            className="input"
            type="search"
            placeholder={tr(locale, '搜索圈子名称或简介', 'Search name or intro')}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <select className="input" value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">{tr(locale, '全部分类', 'All categories')}</option>
            {categoryOptions.map((option) => (
              <option key={option} value={option}>{option}</option>
            ))}
          </select>
          <button type="button" className="btn ghost" onClick={resetFilters}>{tr(locale, '重置', 'Reset')}</button>
        </div>
      </section>

      {/* 匿名访客：清单与空态可读，创建圈子是写操作，先引导登录 */}
      {!hasSession && (
        <section className="panel">{/* 执行当前业务步骤 */}
          <p className="muted">{tr(locale, '登录后可创建圈子，或加入感兴趣的圈子。', 'Sign in to create a circle or join one.')}</p>
          <button type="button" className="btn ghost" onClick={() => onRequireLogin?.()}>{/* 点击触发登录引导，不发起匿名写请求 */}
            {tr(locale, '登录账号', 'Sign in')}
          </button>
        </section>
      )}

      {hasSession && (
        <section className="panel">{/* 执行当前业务步骤 */}
          <button type="button" className="btn ghost" onClick={() => setCreateOpen((v) => !v)}>{/* 执行当前业务步骤 */}
            {createOpen ? tr(locale, '收起创建表单', 'Close form') : tr(locale, '创建圈子', 'Create circle')}
          </button>
          {createOpen && (
            <div className="tool-form">{/* 执行当前业务步骤 */}
              <label className="circle-field">
                <input className="input" placeholder={tr(locale, '标识 slug（小写字母 / 数字 / 连字符）', 'Slug (lowercase letters / digits / hyphen)')} value={form.slug} aria-invalid={Boolean(formErrors.slug)} onChange={(e) => setForm({ ...form, slug: e.target.value })} />
                {formErrors.slug ? <span className="circle-field-error">{formErrors.slug}</span> : null}
              </label>
              <label className="circle-field">
                <input className="input" placeholder={tr(locale, '圈子名称', 'Name')} value={form.name} aria-invalid={Boolean(formErrors.name)} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                {formErrors.name ? <span className="circle-field-error">{formErrors.name}</span> : null}
              </label>
              <label className="circle-field">
                <textarea className="input" rows={2} placeholder={tr(locale, '简介', 'Intro')} value={form.intro} aria-invalid={Boolean(formErrors.intro)} onChange={(e) => setForm({ ...form, intro: e.target.value })} />
                {formErrors.intro ? <span className="circle-field-error">{formErrors.intro}</span> : null}
              </label>
              <label className="circle-field">
                <input className="input" placeholder={tr(locale, '分类（可选）', 'Category (optional)')} value={form.category} aria-invalid={Boolean(formErrors.category)} onChange={(e) => setForm({ ...form, category: e.target.value })} />
                {formErrors.category ? <span className="circle-field-error">{formErrors.category}</span> : null}
              </label>
              <select className="input" value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value as CircleForm['visibility'] })}>{/* 执行当前业务步骤 */}
                <option value="public">{tr(locale, '公开', 'Public')}</option>
                <option value="private">{tr(locale, '私密', 'Private')}</option>
              </select>
              <select className="input" value={form.join_mode} onChange={(e) => setForm({ ...form, join_mode: e.target.value as CircleForm['join_mode'] })}>{/* 执行当前业务步骤 */}
                <option value="open">{tr(locale, '自由加入', 'Open')}</option>
                <option value="approve">{tr(locale, '审核加入', 'Approval')}</option>
                <option value="invite">{tr(locale, '邀请加入', 'Invite only')}</option>
              </select>
              <input className="input" type="number" min={0} placeholder={tr(locale, '成员上限（0 不限）', 'Member limit (0 = unlimited)')} value={form.member_limit} onChange={(e) => setForm({ ...form, member_limit: e.target.value })} />
              <button type="button" className="btn primary" disabled={busy} onClick={() => void submitCreate()}>{/* 执行当前业务步骤 */}
                {tr(locale, '提交创建', 'Create')}
              </button>
            </div>
          )}
        </section>
      )}

      {loading ? (
        <ListSkeleton count={6} variant="card" /> // 首屏卡片骨架：与真实网格同比例，加载完成原位替换
      ) : items.length === 0 ? (
        <EmptyState kind="search" title={tr(locale, '没有匹配的圈子', 'No matching circles')} hint={tr(locale, '换个关键词或分类试试，也可以创建自己的圈子。', 'Try another keyword or category, or create one.')} />
      ) : (
        <div className="commerce-grid tools-grid">{/* 执行当前业务步骤 */}
          {items.map((circle) => (
            <article className="panel tool-card" key={circle.slug}>{/* 执行当前业务步骤 */}
              <div className="panel-head">{/* 执行当前业务步骤 */}
                <h3>{circle.name}</h3>
                <span className="deploy-badge">{visibilityLabel(locale, circle.visibility)}</span>
              </div>
              <p className="muted">{circle.intro || tr(locale, '暂无简介', 'No intro')}</p>
              <div className="row">{/* 执行当前业务步骤 */}
                <span className="muted">{joinModeLabel(locale, circle.join_mode)} · {tr(locale, '成员', 'Members')} {circle.member_count}</span>
              </div>
              <div className="row">{/* 执行当前业务步骤 */}
                <button type="button" className="btn ghost small" onClick={() => void openDetail(circle.slug)}>{/* 执行当前业务步骤 */}
                  {tr(locale, '详情', 'Details')}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* 加载更多：后端 page/limit 契约内翻下一页；已取完总数时不再渲染入口 */}
      {!loading && items.length > 0 && items.length < total ? (
        <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}>
          <button type="button" className="btn ghost" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? tr(locale, '加载中…', 'Loading…') : tr(locale, '加载更多', 'Load more')}
          </button>
        </div>
      ) : null}

      {/* 创建表单行内字段错误位样式：错误文案就近挂在输入框下方 */}
      <style>{`
        .circle-field { display: block; }
        .circle-field-error { display: block; margin: 2px 0 6px; font-size: var(--fs-xs, 12px); color: var(--danger, #d93025); }
      `}</style>
    </div>
  ); // 执行当前业务步骤
} // 代码块结束
