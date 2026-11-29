/**
 * 社区内容详情页（深链接）：
 *   - /community/news/announcement/:id 公告
 *   - /community/news/changelog/:id    更新日志
 *   - /community/news/feed/:id         原 /news 统一内容流条目
 * 数据来自公开只读详情端点（/announcements/:id、/changelog/:id、/content/items/:id），
 * 按主键直取，不再拉全量清单后本地 find；不新增数据源、不复制静态文案；
 * 条目缺失（404）与接口失败分流到不同空态，失败可重试，缺失给出可返回的提示而不是白屏。
 * 论坛帖子详情由 Community 自身渲染（/community/post/:id），此处只负责资讯类内容。
 */

import { useEffect, useRef, useState } from 'react'; // 状态与副作用
import type { Locale } from '@mim/i18n'; // 语言类型
import { api, ApiError } from '../api'; // 接口客户端 + 统一错误类型：404 与其他失败分流到不同空态
import { authorProfile, threadDetail, type CommunityTag } from '../api/community.js'; // 论坛帖子详情 + 作者公开卡：内容流来源为 community_thread 时补齐媒体、作者与标签口径
import { resolvePublicUrl } from '../api/request.js'; // 公开地址归一化：API 签名链接与 Web 静态产物分流
import type { CommunityThreadMedia } from '../api'; // 帖子媒体（图片 / 视频 + 时长与分辨率）
import { navigatePath, pathOf } from '../router'; // 站内导航与深链接构造
import { EmptyState } from '../empty-state'; // 空态共享组件：插图 + 标题 + 说明 + 操作槽位
import { DetailSkeleton } from '../components/list-skeleton'; // 详情骨架统一组件：替换本页手写骨架行
import { pushRecentThread } from '../lib/local-prefs.js'; // 本地偏好：最近浏览 LRU 记录

/** 资讯类内容形态：公告 / 更新日志 / 统一内容流。 */
export type ContentKind = 'announcement' | 'changelog' | 'feed';

/** 归一化后的详情视图模型：三种数据源统一成同一份渲染结构。 */
interface DetailItem {
  id: string; // 主键
  title: string; // 标题
  body: string; // 正文
  meta: string; // 元信息行（来源 / 版本 / 时间）
  link?: { label: string; path: string }; // 关联入口（如论坛原帖）
  media?: CommunityThreadMedia[]; // 论坛来源的图片 / 视频（锁定帖为空）
  priceCents?: number; // 原帖定价（分），用于锁定提示
  author?: { id: string; name: string; level: number; badgeCount: number; postCount: number } | null; // 作者公开卡：昵称 / 等级 / 徽章数 / 发帖数（目录视图下线后仅静态展示）
  tags?: CommunityTag[]; // 该帖标签 chips：纯展示，不再跳转检索页
} // 详情视图模型字段结束

interface Props { // 组件入参：界面语言 / 形态段 / 主键
  locale: Locale; // 当前界面语言
  kind: string; // 路径中的形态段，非法值按缺失处理
  id: string; // 条目主键
} // 入参定义结束

/** 按语言取文案。 */
function tr(locale: Locale, zh: string, en: string): string {
  return locale === 'en-US' ? en : zh; // 返回当前函数的处理结果
} // tr 结束

/** ISO 时间截取到分钟；非法时间回落空串。 */
function fmtTime(iso?: string | null): string {
  if (!iso) return ''; // 无时间
  const time = Date.parse(iso); // 时间戳
  return Number.isNaN(time) ? '' : new Date(time).toISOString().slice(0, 16).replace('T', ' '); // 返回当前函数的处理结果
} // fmtTime 结束

/** 内容流来源文案。 */
function feedSourceLabel(locale: Locale, source: string): string {
  if (source === 'circle_post') return tr(locale, '圈子动态', 'Circle post'); // 圈子动态
  if (source === 'circle_notice') return tr(locale, '圈内公告', 'Circle notice'); // 圈内公告
  return tr(locale, '论坛主题', 'Forum thread'); // 默认论坛主题
} // feedSourceLabel 结束

/** 正文里是否是图片地址（用于直接渲染图片）。 */
const IMAGE_LINE = /^https?:\/\/\S+\.(?:png|jpe?g|gif|webp|svg)(?:\?\S*)?$/i;

/** 正文里是否是视频地址（用于直接渲染播放器）。 */
const VIDEO_LINE = /^https?:\/\/\S+\.(?:mp4|webm|mov|m4v)(?:\?\S*)?$/i;

/** 媒体地址归一化：绝对地址原样用，签名链接 / 静态素材由统一解析器分流补前缀。 */
function mediaSrc(url: string): string {
  if (!url) return ''; // 空串交给调用方按无地址处理
  return resolvePublicUrl(url); // /api/ 签名链接补 API 源，/catalog、/demo 等静态路径补站点前缀
} // mediaSrc 结束

/** 视频时长：秒 → m:ss；未知返回空串。 */
function durationText(seconds?: number): string {
  if (!seconds || seconds < 0) return ''; // 未知时长不展示
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`; // 归一化到 2 位秒
} // durationText 结束

/** 帖子媒体网格：图片直接展示，视频带封面、时长与分辨率。 */
function ThreadMedia({ media, title }: { media: CommunityThreadMedia[]; title: string }) {
  return ( // 媒体网格外层容器
    <div className="community-media"> // 逐条渲染图片 / 视频
      {media.map((item, index) => ( // 单项媒体容器（按 kind 分流样式）
        <div
          key={`${item.url}-${index}`}
          className={`community-media-item is-${item.kind}`}
          style={item.width != null && item.height != null && item.width > 0 && item.height > 0 ? { aspectRatio: `${item.width} / ${item.height}` } : undefined} // 有宽高按真实比例，缺省回落 CSS 卡片封面比例
        > // 视频分支判定
          {item.kind === 'video' ? ( // 视频片段包裹（封面 + 时长元信息）
            <> // 视频元素：封面可选、内联播放、仅预取元数据
              <video src={mediaSrc(item.url)} poster={item.poster_url ? mediaSrc(item.poster_url) : undefined} controls playsInline preload="metadata" /> // 时长或分辨率任一存在才展示元信息行
              {(durationText(item.duration_seconds) || (item.width && item.height)) && ( // 元信息行容器
                <div className="community-media-meta"> // 时长与分辨率拼接为单一展示串
                  {[durationText(item.duration_seconds), item.width && item.height ? `${item.width}×${item.height}` : ''].filter(Boolean).join(' · ')} // 元信息行结束
                </div> // 元信息条件结束
              )} // 视频片段结束
            </> // 图片分支
          ) : ( // 图片元素：懒加载 + 异步解码
            <img src={mediaSrc(item.url)} alt={`${title} ${index + 1}`} loading="lazy" decoding="async" /> // 分支三元结束
          )} // 单项媒体容器结束
        </div> // 媒体遍历结束
      ))} // 媒体网格结束
    </div> // 组件返回结束
  ); // 网格 JSX 返回结束
} // ThreadMedia 结束

/** 单行富文本：图片 / 视频直出，普通行内链接可点击，其余按纯文本。 */
function RichLine({ line }: { line: string }) {
  const trimmed = line.trim(); // 去掉首尾空白
  if (VIDEO_LINE.test(trimmed)) { // 视频直链
    return <video className="rich-video" src={trimmed} controls playsInline preload="metadata" />; // 直接播放
  } // 视频分支结束
  if (IMAGE_LINE.test(trimmed)) { // 图片直链
    return <img className="rich-image" src={trimmed} alt="" loading="lazy" decoding="async" />; // 直接展示图片
  } // 图片分支结束
  const parts = line.split(/(https?:\/\/[^\s]+)/g); // 按链接切分
  return ( // 行内富文本段落
    <p> // 按链接片段逐条渲染
      {parts.map((part, index) => ( // 命中 http 链接则渲染为外链
        /^https?:\/\//.test(part)
          ? <a key={index} href={part} target="_blank" rel="noopener noreferrer">{part}</a> // 外链：新标签打开，noopener 阻断反向窗口访问，noreferrer 不携带来源
          : <span key={index}>{part}</span> // 普通文本片段按 span 展示
      ))} // 片段遍历结束
    </p> // 段落结束
  ); // RichLine 返回结束
} // RichLine 结束

/** 富文本正文：支持 ``` 代码块、图片直链与行内链接。 */
export function RichBody({ text }: { text: string }) {
  const blocks = (text ?? '').replace(/\r\n/g, '\n').split(/```/); // 奇数段为代码块
  return ( // 富文本正文容器
    <div className="rich-body"> // 按代码围栏切出的代码块 / 普通段逐条渲染
      {blocks.map((block, index) => ( // 奇数段为代码块
        index % 2 === 1 // 代码块用 pre/code 展示
          ? <pre key={index}><code>{block.replace(/^[a-zA-Z0-9_-]*\n/, '')}</code></pre> // 普通段落分支
          : ( // 普通段容器
            <div key={index}> // 按行切分并过滤空行
              {block.split('\n').filter((line) => line.trim()).map((line, lineIndex) => ( // 单行富文本渲染
                <RichLine key={lineIndex} line={line} /> // 行遍历结束
              ))} // 普通段容器结束
            </div> // 分支结束
          ) // 段遍历结束
      ))} // 正文容器结束
    </div> // RichBody 返回结束
  ); // RichBody 组件结束
} // RichBody 结束

/** 返回列表的目标地址：保留公告动态页签与对应子页签。 */
function backPath(kind: string): string {
  const panel = kind === 'feed' ? 'feed' : kind === 'changelog' ? 'changelog' : 'announcements'; // 子页签
  return pathOf('community', '', `ctab=${panel}`); // 落到公告动态对应子页签
} // backPath 结束

/** 资讯条目详情页。 */
export function ContentDetail({ locale, kind, id }: Props) {
  const [item, setItem] = useState<DetailItem | null>(null); // 归一化后的条目
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading'); // 加载状态：失败与「条目不存在」分开，失败可重试
  const [attempt, setAttempt] = useState(0); // 重试计数：变化时重新触发加载
  const [copyNotice, setCopyNotice] = useState<'ok' | 'fallback' | null>(null); // 复制结果瞬时提示：ok 已复制，fallback 剪贴板不可用
  const copyTimerRef = useRef<number | null>(null); // 复制提示定时器：卸载与重触时清理，避免残留回写

  // 卸载时收回复制提示定时器，防止组件销毁后回写状态
  useEffect(() => () => { // 清理函数
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); // 清掉待触发的提示收回
  }, []);

  useEffect(() => { // 条目加载副作用
    let alive = true; // 卸载后不再写状态
    const load = async (): Promise<DetailItem | null> => { // 异步加载函数：按形态段直取对应公开详情端点
      if (kind === 'announcement') { // 公告：按 id 直取公开详情；非 published / 过期 / 不存在由后端回 404
        const { announcement } = await api.content.announcement(id); // 公开投影：id/title/body/level/pinned/published_at
        return { id: announcement.id, title: announcement.title, body: announcement.body, meta: `${tr(locale, '公告', 'Announcement')} · ${fmtTime(announcement.published_at)}` }; // 归一化为详情模型
      } // 公告分支结束
      if (kind === 'changelog') { // 更新日志：按 id 直取；草稿 / 归档 / 不存在由后端回 404
        const { entry } = await api.content.changelogEntry(id); // 公开投影：version/title/body/changes/published_at
        return { id: entry.id, title: entry.title, body: entry.body, meta: `${tr(locale, '更新日志', 'Changelog')} · ${entry.version} · ${fmtTime(entry.published_at)}` }; // 归一化模型（含版本号与发布时间）
      } // 日志分支结束
      if (kind === 'feed') { // 统一内容流：论坛 / 圈子动态，按 id 直取回填快照
        const item = (await api.content.feedItem(id)).item; // 快照投影：本表无封面 / 未解锁媒体，付费墙与媒体地址仍以源端点为准
        const detail: DetailItem = { // 组装归一化详情对象
          id: item.id, // 主键
          title: item.title, // 标题
          body: item.body || item.summary, // 正文优先取 body，回落 summary
          meta: `${feedSourceLabel(locale, item.source)} · ${fmtTime(item.created_at)}`, // 元信息行：来源标签 + 发布时间
          // 论坛主题可直达原帖详情；圈子内容暂无独立详情页，不伪造入口
          link: item.source === 'community_thread'
            ? { label: tr(locale, '查看原帖与评论', 'Open thread and comments'), path: pathOf('community', `post/${encodeURIComponent(item.source_id)}`) } // 论坛原帖深链接（帖子详情页）
            : undefined, // 非论坛来源不挂关联入口
        }; // 详情收口
        if (item.source === 'community_thread') { // 原帖媒体：与帖子详情同一份付费墙口径
          try { // 原帖不可读时退回内容流摘要，不影响正文展示
            const page = await threadDetail(item.source_id); // 详情已按解锁态隐藏锁定媒体
            detail.media = page.thread.media ?? []; // 图片 / 视频（含时长与分辨率）
            detail.priceCents = page.thread.price_cents ?? 0; // 用于锁定提示
            detail.tags = (page.thread as { tags?: CommunityTag[] }).tags ?? []; // 标签 chips（元信息不随付费墙隐藏）
            const authorId = page.thread.author_id; // 作者主键：存在才拉公开卡
            if (authorId) { // 作者卡只读聚合：昵称 / 等级 / 徽章数 / 发帖数
              try { // 作者接口失败不阻断正文
                const profile = await authorProfile(authorId); // 公开端点，匿名可读
                detail.author = { // 组装作者卡视图模型
                  id: profile.author.id, // 内部主键（深链接用）
                  name: profile.author.display_name, // 昵称
                  level: profile.author.level, // 等级
                  badgeCount: profile.author.badge_count, // 徽章数
                  postCount: profile.author.post_count, // 发帖数
                }; // 组装结束
              } catch { /* 作者卡缺失：正文照常展示 */ }
            } // 作者拉取结束
          } catch { /* 详情接口失败不阻断，保留摘要 */ }
        } // 论坛来源结束
        return detail; // 返回归一化条目
      } // 内容流分支结束
      return null; // 非法形态
    }; // load 结束
    setState('loading'); // 切换条目时回到加载态
    setItem(null); // 清空旧条目，避免闪旧内容
    void load().then((next) => { // 异步加载完成回调
      if (!alive) return; // 已卸载
      if (!next) { setState('missing'); return; } // 条目缺失
      setItem(next); // 落库归一化条目
      pushRecentThread({ id: next.id, title: next.title }); // 记入最近浏览（本地 LRU，不接后端）
      setState('ready'); // 切换到就绪态
    }).catch((err) => { // 加载失败回调：404 判「条目不存在 / 已下线」，其余网络 / 5xx 判可重试失败
      if (!alive) return; // 已卸载
      setState(err instanceof ApiError && err.status === 404 ? 'missing' : 'failed'); // 404 走缺失空态，其余走重试空态
    }); // 失败回调结束
    return () => { alive = false; }; // 清理
  }, [kind, id, locale, attempt]); // 副作用依赖：形态 / 主键 / 语言 / 重试次数

  /** 复制当前深链接；剪贴板不可用时在条内展示地址供手动复制，不再弹 alert 打断阅读。 */
  async function copyLink() {
    const url = window.location.href; // 当前深链接
    const flash = (kind: 'ok' | 'fallback') => { // 瞬时提示：2.4 秒后自动收回
      setCopyNotice(kind); // 写入提示态
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); // 清掉上一轮未触发的收回定时器
      copyTimerRef.current = window.setTimeout(() => setCopyNotice(null), 2400); // 到期收回提示
    }; // flash 结束
    try { // 剪贴板优先写入
      await navigator.clipboard?.writeText(url); // 优先剪贴板
      flash('ok'); // 成功：内联「链接已复制」
    } catch { // 剪贴板不可用回落：条内展示地址，由用户手动选中复制
      flash('fallback'); // 降级：内联展示地址
    } // 代码块结束
  } // copyLink 结束

  return ( // 详情页 JSX 返回
    <article className="content-detail ui-card ui-card--feature"> // 详情卡片外壳
      <div className="content-detail-bar"> // 顶部操作条
        <button type="button" onClick={() => navigatePath(backPath(kind))}>{tr(locale, '← 返回列表', '← Back to list')}</button> // 返回列表按钮
        <button type="button" onClick={() => void copyLink()}>{tr(locale, '复制链接', 'Copy link')}</button> // 复制链接按钮
      </div> // 操作条结束
      {copyNotice === 'ok' && ( // 复制成功：内联瞬时提示，读屏即时播报
        <p className="copy-tip success" role="status">{tr(locale, '链接已复制', 'Link copied')}</p>
      )}
      {copyNotice === 'fallback' && ( // 剪贴板不可用：条内展示地址供手动选中复制
        <p className="copy-tip warning" role="status">
          {tr(locale, '剪贴板不可用，请手动复制地址：', 'Clipboard unavailable. Copy the link manually: ')}
          <span className="copy-tip-url">{window.location.href}</span>
        </p>
      )}
      {state === 'loading' && <DetailSkeleton />} // 加载态：复用共享详情骨架，不再手写骨架行
      {state === 'missing' && ( // 条目缺失空态条件渲染
        <EmptyState kind="post" title={tr(locale, '条目不存在或已下线', 'This entry does not exist or has been removed')} hint={tr(locale, '返回列表看看其他内容。', 'Go back to the list for other content.')} /> // 缺失空态：标题 + 返回引导
      )} // 缺失条件结束
      {state === 'failed' && ( // 加载失败空态条件渲染
        <EmptyState // 失败空态容器
          kind="default" // 默认插图形态
          title={tr(locale, '内容加载失败', 'Failed to load')} // 失败标题
          hint={tr(locale, '网络或服务暂时不可用，请稍后重试。', 'The network or service is unavailable. Please try again.')} // 失败说明
          action={<button type="button" className="btn small" onClick={() => setAttempt((n) => n + 1)}>{tr(locale, '重试', 'Retry')}</button>} // 重试操作按钮（递增 attempt 触发重载）
        /> // 空态组件结束
      )} // 失败条件结束
      {state === 'ready' && item && ( // 就绪且有条目时渲染正文
        <> // 片段包裹（多根元素）
          <p className="community-card-meta">{item.meta}</p> // 元信息行
          {/* 作者公开卡：昵称 / 等级 / 徽章数 / 发帖数；目录视图下线后仅静态展示，不再跳转作者页 */}
          {item.author && ( // 作者公开卡条件渲染
            <div className="content-detail-author" role="note" aria-disabled="true"> // 作者卡：无作者页路由，纯静态置灰、不可点击
              <span className="content-detail-author-name">{item.author.name}</span> // 作者昵称
              <span className="content-detail-author-meta">Lv.{item.author.level} · {item.author.badgeCount} {tr(locale, '徽章', 'badges')} · {item.author.postCount} {tr(locale, '帖', 'posts')}</span> // 等级 / 徽章数 / 发帖数
            </div> // 作者卡容器结束
          )} // 作者卡条件结束
          <h1>{item.title}</h1> // 详情标题
          {/* 该帖标签 chips：纯展示，目录检索视图下线后不再带 tag 跳转 */}
          {item.tags && item.tags.length > 0 && ( // 标签 chips 条件渲染
            <div className="content-detail-tags"> // 标签容器
              {item.tags.map((tag) => ( // 逐条渲染标签
                <span key={tag.slug} className="content-detail-tag">#{tag.name}</span> // 单个标签 chip（纯展示）
              ))} // 标签遍历结束
            </div> // 标签容器结束
          )} // 标签条件结束
          {item.link && ( // 关联入口条件渲染
            <a className="content-detail-link" href={item.link.path} onClick={(event) => { event.preventDefault(); navigatePath(item.link!.path); }}>{item.link.label} →</a> // 关联外链：拦截默认跳转走站内导航
          )} // 关联入口条件结束
          {(item.media?.length ?? 0) > 0 && <ThreadMedia media={item.media!} title={item.title} />} // 有媒体时渲染媒体网格
          {(item.media?.length ?? 0) === 0 && (item.priceCents ?? 0) > 0 && ( // 无媒体但有定价时展示付费墙提示
            <div className="community-paywall"> // 付费墙容器
              <strong>{tr(locale, '这是一篇付费内容', 'This is paid content')}</strong> // 付费标题
              <p>{tr(locale, '图片与视频已按付费墙隐藏，解锁原帖后可查看；作者与 VIP 会员免购。', 'Images and videos are hidden behind the paywall. Unlock the original thread to view them; authors and VIP members are exempt.')}</p> // 付费说明：媒体已隐藏，解锁后可见
            </div> // 付费墙容器结束
          )} // 付费墙条件结束
          <RichBody text={item.body} /> // 渲染富文本正文
        </> // 片段结束
      )} // 就绪条件结束
      {/* 内联样式块：作者卡与标签 chip 的局部样式，避免污染全局表 */}
      <style>{`
        .content-detail-author { display: inline-flex; flex-direction: column; gap: 2px; align-items: flex-start; padding: var(--sp-2) 0; border: none; background: none; text-align: left; cursor: default; } /* 作者卡内联样式：无作者页路由，置灰不可点 */
        .content-detail-author-name { font-weight: 600; color: var(--text-muted); } /* 作者昵称样式：次要色表达静态不可点 */
        .content-detail-author-meta { color: var(--text-muted); font-size: .8rem; } /* 作者元信息样式：走令牌，不再写死浅色兜底 */
        .rich-image { background: var(--media-bg); min-height: 120px; } /* 正文图片懒加载占位：加载前保留深色底与最低高度，避免布局塌陷 */
        .content-detail-tags { display: flex; gap: 6px; flex-wrap: wrap; margin: var(--sp-2) 0; } /* 标签容器样式 */
        .content-detail-tag { padding: 3px 10px; border: 1px solid var(--border-strong); border-radius: var(--radius-pill); background: var(--surface); font-size: .8rem; cursor: default; } /* 单个标签 chip 样式：描边 / 表面走令牌，去除 #ddd/#fff 硬编码兜底 */
        .copy-tip { margin: var(--sp-2) 0 0; font-size: var(--fs-sm); } /* 复制结果内联提示：与操作条同表面，不弹 alert */
        .copy-tip-url { word-break: break-all; } /* 降级展示的长链接允许断行，避免撑破卡片 */
      `}</style>
    </article> // 详情卡片外壳结束
  ); // JSX 返回结束
} // ContentDetail 结束
