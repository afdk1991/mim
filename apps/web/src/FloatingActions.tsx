// 悬浮按钮层：右下 / 左下的回到顶部、联系入口与分享面板。
// 取值全部来自站点选项（后台可开关），本组件只负责渲染与交互，不做任何兜底配置判断以外的业务决策。

import { useEffect, useRef, useState } from 'react'; // 本地状态、迟滞引用与滚动监听
import type { SiteOptions } from './site-options'; // 站点选项结构

/** 分享渠道到外链的映射：微信无法网页直分享，只提示复制 + 打开微信 */
const SHARE_URL = {
  weibo: (url: string, title: string) => `https://service.weibo.com/share/share.php?url=${encodeURIComponent(url)}&title=${encodeURIComponent(title)}`, // 微博分享
  qq: (url: string, title: string) => `https://connect.qq.com/widget/shareqq/index.html?url=${encodeURIComponent(url)}&title=${encodeURIComponent(title)}`, // QQ 分享
  x: (url: string, title: string) => `https://twitter.com/intent/tweet?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`, // X 分享
}; // 映射结束

/** 渠道中文名：按钮与无障碍标签共用 */
const SHARE_LABEL: Record<string, string> = { wechat: '微信', weibo: '微博', qq: 'QQ', x: 'X', copy: '复制链接' }; // 标签表

/** 入参：站点选项 + 语言 */
interface Props {
  options: SiteOptions; // 站点选项
  locale: string; // 当前语言（en-US 为英文）
} // Props 结束

/** 滚动边界阈值：距顶部 / 底部不足一屏余量时不展示对应方向按钮 */
const SCROLL_THRESHOLD = 480;

/** 临界缓冲带：阈值上下各留一档余量，避免在临界点反复闪烁 */
const SCROLL_BUFFER = 24;

/** 平滑滚动口径：系统开启「减少动态效果」时降级为即时滚动 */
function scrollBehavior(): ScrollBehavior {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto' // 尊重系统减弱动效偏好，不平滑滚动
    : 'smooth'; // 默认走平滑滚动
} // scrollBehavior 结束

/** 计算当前可滚动余量：文档高 - 视口高，再扣掉已滚动距离，负值夹到 0 */
function maxScrollY(): number {
  return Math.max(0, document.documentElement.scrollHeight - window.innerHeight); // 可滚动总距离
} // maxScrollY 结束

/** 悬浮按钮层：只在选项开启时渲染；双向快拉键按滚动边界显隐 */
export function FloatingActions({ options, locale }: Props) {
  const [showTop, setShowTop] = useState(false); // 「回到顶部」是否可点（滚动阈值）
  const [showBottom, setShowBottom] = useState(false); // 「拉到底部」是否可点（距底部阈值）
  const [shareOpen, setShareOpen] = useState(false); // 分享面板开合
  const [copied, setCopied] = useState(false); // 复制成功的瞬时提示
  // 显隐迟滞引用：已显示的方向回落到内阈值才隐藏，未显示的越过外阈值才显示，防临界闪烁
  const topShown = useRef(false); // 回到顶部当前是否已展示
  const bottomShown = useRef(false); // 拉到底部当前是否已展示

  useEffect(() => {
    function onScroll() {
      const remaining = maxScrollY() - window.scrollY; // 距页面底部的剩余距离
      // 迟滞判断：外阈值之外才显示，内阈值之内才隐藏，中间带保持原状态
      const nextTop = topShown.current
        ? window.scrollY > SCROLL_THRESHOLD - SCROLL_BUFFER
        : window.scrollY > SCROLL_THRESHOLD + SCROLL_BUFFER;
      const nextBottom = bottomShown.current
        ? remaining > SCROLL_THRESHOLD - SCROLL_BUFFER
        : remaining > SCROLL_THRESHOLD + SCROLL_BUFFER;
      if (nextTop !== topShown.current) { topShown.current = nextTop; setShowTop(nextTop); } // 状态变化才刷视图
      if (nextBottom !== bottomShown.current) { bottomShown.current = nextBottom; setShowBottom(nextBottom); }
    } // onScroll 结束
    onScroll(); // 首帧同步一次，避免刷新后停在中段却没有按钮
    window.addEventListener('scroll', onScroll, { passive: true }); // 被动监听，不阻塞滚动
    // 异步列表 / 图片加载后文档高会增长：DOM 节点增删时再重算一次边界，避免首帧矮文档把方向按钮漏显
    // 注意：ResizeObserver 只看元素内容盒尺寸，页面超出视口的滚动高度增长不会触发它，故用 MutationObserver 盯 body 子树
    let observer: MutationObserver | undefined; // 结构观察器（不支持时静默跳过）
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(onScroll); // 观察 body 子树节点与文本变化
      observer.observe(document.body, { childList: true, subtree: true, characterData: true }); // 覆盖列表 / 卡片 / 图片插入
    } // 观察器结束
    window.addEventListener('load', onScroll); // 资源加载完成后再校一次边界
    return () => {
      window.removeEventListener('scroll', onScroll); // 卸载清理
      window.removeEventListener('load', onScroll); // 卸载清理 load 监听
      observer?.disconnect(); // 断开结构观察
    }; // 清理结束
  }, []); // 只挂一次

  if (!options.floatingEnabled) return null; // 总开关关闭即不渲染

  const side = options.floatingPosition === 'left' ? 'left' : 'right'; // 位置
  const canShare = options.shareEnabled && options.sharePlatforms.length > 0; // 分享面板是否可用
  const title = document.title; // 分享标题取当前页面标题

  /** 点击分享渠道：能直达外链的直接开新窗，微信与复制走剪贴板 */
  function handleShare(channel: string) {
    const url = window.location.href; // 当前地址
    if (channel === 'copy' || channel === 'wechat') {
      void navigator.clipboard
        ?.writeText(url)
        .then(() => {
          setCopied(true); // 提示已复制
          window.setTimeout(() => setCopied(false), 1600); // 1.6 秒后收回
        })
        .catch(() => {
          setCopied(false); // 剪贴板不可用时不谎报成功
        });
      return; // 走剪贴板分支
    }
    const build = SHARE_URL[channel as keyof typeof SHARE_URL]; // 取映射函数
    if (!build) return; // 未知渠道不处理
    window.open(build(url, title), '_blank', 'noopener,noreferrer'); // 新窗打开
  } // handleShare 结束

  /** 拉到底部/最新：优先定位页面内最新消息锚点，容器不可得时回退窗口平滑滚到底 */
  function jumpToBottom() {
    const anchor = document.querySelector<HTMLElement>('[data-scroll-bottom]'); // 会话消息末尾等内部锚点
    if (anchor) {
      anchor.scrollIntoView({ behavior: scrollBehavior(), block: 'end' }); // 定位到锚点末尾（尊重减弱动效偏好）
      return; // 命中内部锚点后不再叠加窗口滚动
    }
    window.scrollTo({ top: maxScrollY(), behavior: scrollBehavior() }); // 回退：整页滚到底
  } // jumpToBottom 结束

  return (
    <div className={`float-actions ${side}`} aria-label={locale === 'en-US' ? 'Quick actions' : '快捷操作'}>
      {canShare && (
        <>
          {shareOpen && (
            <div className="float-share" role="menu">
              {options.sharePlatforms.map((channel) => (
                <button key={channel} type="button" role="menuitem" className="float-share-item" onClick={() => handleShare(channel)}>
                  {SHARE_LABEL[channel] ?? channel}
                </button>
              ))}
              {copied && <span className="float-share-tip" aria-live="polite">{locale === 'en-US' ? 'Link copied' : '链接已复制'}</span>}
            </div>
          )}
          <button
            type="button"
            className="float-btn"
            onClick={() => setShareOpen((open) => !open)}
            aria-expanded={shareOpen}
            title={locale === 'en-US' ? 'Share' : '分享'}
          >
            {locale === 'en-US' ? 'Share' : '分享'}
          </button>
        </>
      )}
      {options.floatingContact && (
        <a
          className="float-btn"
          href={options.floatingContactUrl || '#/community'}
          title={locale === 'en-US' ? 'Contact' : '联系'}
        >
          {locale === 'en-US' ? 'Contact' : '联系'}
        </a>
      )}
      {options.floatingBackToTop && showTop && (
        <button
          type="button"
          className="float-btn"
          onClick={() => window.scrollTo({ top: 0, behavior: scrollBehavior() })}
          aria-label={locale === 'en-US' ? 'Back to top' : '回到顶部'}
          title={locale === 'en-US' ? 'Back to top' : '回到顶部'}
        >
          ↑
        </button>
      )}
      {options.floatingJumpToBottom && showBottom && (
        <button
          type="button"
          className="float-btn"
          onClick={jumpToBottom}
          aria-label={locale === 'en-US' ? 'Jump to latest' : '拉到底部/最新'}
          title={locale === 'en-US' ? 'Jump to bottom' : '拉到底部/最新'}
        >
          ↓
        </button>
      )}
    </div>
  ); // 返回悬浮层
} // FloatingActions 结束
