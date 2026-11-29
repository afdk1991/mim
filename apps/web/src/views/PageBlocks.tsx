/** 公共页面区块渲染器：消费后台 page_blocks 配置，首页 / 论坛共用 */

import { useEffect, useState } from 'react'; // 引入依赖、类型或本地模块绑定
import { api } from '../api'; // 引入依赖、类型或本地模块绑定
import type { CommunityThread, PageBlock, ShopProduct } from '../api'; // 引入依赖、类型或本地模块绑定
import { formatCurrency } from '@mim/i18n'; // 金额格式化单一实现，避免此处手工拼「¥」
import { baseOf } from '../router'; // 引入依赖、类型或本地模块绑定
import { EmptyState } from '../empty-state'; // 空态共享组件：插图 + 标题 + 说明
import { ListSkeleton } from '../components/list-skeleton'; // 列表骨架统一组件

interface Props { // 视图参数
  page: 'home' | 'forum' | string; // 页面标识
  locale?: 'zh-CN' | 'en-US'; // 语言
  hideHero?: boolean; // 隐藏 hero 大卡：社区页顶部聚合头已展示同一组标题与副标题
} // 代码块结束

/** 首页内置默认区块：接口失败或后台清空配置时兜底，保证匿名访客不白屏 */
const DEFAULT_HOME_BLOCKS: PageBlock[] = [
  { // 头图：与后端初始种子保持一致
    id: 'default-home-hero', page: 'home', kind: 'hero', sort_order: 1, config_json: '', updated_at: '', // 固定兜底标识
    config: { title: 'Mim 社区', subtitle: '分享图文、视频与图集作品，开通付费阅读，也能逛社区商城。', cta: { label: '进入社区', href: '/community' } }, // 默认文案：与后端种子一致，面向访客
  }, // hero 结束
  { // 特性卡片
    id: 'default-home-features', page: 'home', kind: 'features', sort_order: 2, config_json: '', updated_at: '', // 固定兜底标识
    config: { items: [{ title: '付费内容', text: '图文、视频与图集作品，支持单篇解锁阅读' }, { title: '社区商城', text: '实物商品、自动发卡与人工发货' }, { title: '论坛互动', text: '按板块与圈子交流，可发帖、回帖和收藏' }] }, // 默认卖点：与后端种子一致
  }, // features 结束
  { // 公告入口
    id: 'default-home-announce', page: 'home', kind: 'announcements', sort_order: 3, config_json: '', updated_at: '', // 固定兜底标识
    config: { title: '社区公告', href: '/community?ctab=1', link_label: '查看社区公告' }, // 默认入口：直达公告页签，避免同页跳转像没反应
  }, // announcements 结束
]; // DEFAULT_HOME_BLOCKS 结束

/** 站内链接补挂载前缀，外链原样返回。 */
function hrefOf(raw: unknown): string {
  const value = typeof raw === 'string' ? raw : ''; // 常量 value：保存固定配置或一次性派生值
  if (!value) return baseOf(); // 空链接回站点根
  if (/^https?:\/\//i.test(value)) return value; // 外链不改写
  return baseOf() + value.replace(/^\//, ''); // 站内路径补 /mim/ 等前缀
} // 代码块结束

/** 公告入口链接：指向社区本身时补 ctab=1 直达公告页签，避免点击后仍停在原地、看起来没反应。 */
function announcementHref(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : ''; // 配置里的原始链接
  if (!value) return hrefOf('/community?ctab=1'); // 未配置时落到公告页签
  const samePage = /^(?:https?:\/\/[^/]+)?\/community\/?(?:\?.*)?$/.test(value); // 站内 /community 或同源绝对地址
  return hrefOf(samePage ? '/community?ctab=1' : value); // 同页链接改投公告页签，其余原样
} // announcementHref 结束

/** catalog 封面 2x 档 srcset：与 hrefOf 同一前缀口径；非 catalog 图片返回空串。 */
function coverSrcset(raw: unknown): string {
  const value = typeof raw === 'string' ? raw : ''; // 取原始地址
  if (!value || !value.includes('/catalog/')) return ''; // 非 catalog 静态封面不派生
  const one = hrefOf(value); // 1x 地址与 <img src> 同源同前缀
  const two = one.replace(/([a-z0-9-]+)\.jpg$/, '$1@2x.jpg'); // 同名旁追加 @2x 高清档
  return `${one} 1x, ${two} 2x`; // 密度描述符交浏览器自选
} // 代码块结束

/** 单块渲染：未知类型降级为提示，不抛错、不阻断整页。 */
function Block({ block }: { block: PageBlock }) {
  const config = block.config ?? {}; // 常量 config：保存固定配置或一次性派生值
  if (block.kind === 'hero') { // 条件分支：按判断结果选择后续处理路径
    return ( // 返回当前函数的处理结果
      <section className="page-block hero">{/* 执行当前业务步骤 */}
        <h2>{String(config.title ?? 'Mim')}</h2>
        {config.subtitle ? <p className="muted">{String(config.subtitle)}</p> : null}
        {config.cta && typeof config.cta === 'object' ? (
          <a className="btn primary" href={hrefOf((config.cta as Record<string, unknown>).href)}>{String((config.cta as Record<string, unknown>).label ?? '进入')}</a>
        ) : null}
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'features') { // 条件分支：按判断结果选择后续处理路径
    const items = Array.isArray(config.items) ? (config.items as Array<Record<string, unknown>>) : []; // 常量 items：保存固定配置或一次性派生值
    return ( // 返回当前函数的处理结果
      <section className="page-block">{/* 执行当前业务步骤 */}
        <div className="commerce-grid">{/* 执行当前业务步骤 */}
          {items.map((item) => (
            <article className="panel" key={String(item.title ?? Math.random())}>{/* 执行当前业务步骤 */}
              <div className="panel-head"><h3>{String(item.title ?? '')}</h3></div>
              <p className="muted">{String(item.text ?? '')}</p>
            </article>
          ))}
        </div>
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'tabs') { // 条件分支：按判断结果选择后续处理路径
    const tabs = Array.isArray(config.tabs) ? config.tabs.map(String) : []; // 常量 tabs：保存固定配置或一次性派生值
    return ( // 返回当前函数的处理结果
      <section className="page-block tabs">{/* 执行当前业务步骤 */}
        {tabs.map((tab) => <span className="deploy-badge muted" key={tab}>{tab}</span>)}
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'notice' || block.kind === 'announcements') { // 条件分支：按判断结果选择后续处理路径
    return ( // 返回当前函数的处理结果
      <section className="page-block notice">{/* 执行当前业务步骤 */}
        <div className="panel-head"><h3>{String(config.title ?? (block.kind === 'notice' ? '公告' : '最新公告'))}</h3></div>
        <p className="muted">{String(config.text ?? config.subtitle ?? '新版本、活动与站点通知都会在这里更新。')}</p>
        <a className="link" href={announcementHref(config.href)}>{String(config.link_label ?? '查看社区公告')}</a>
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'button') { // 条件分支：按判断结果选择后续处理路径
    const variant = config.variant === 'ghost' ? 'ghost' : 'primary'; // 常量 variant：保存固定配置或一次性派生值
    return ( // 返回当前函数的处理结果
      <section className="page-block block-button">{/* 执行当前业务步骤 */}
        <a className={`btn ${variant}`} href={hrefOf(config.href)}>{String(config.label ?? '查看详情')}</a>
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'image_text') { // 条件分支：按判断结果选择后续处理路径
    const align = config.align === 'right' ? 'right' : 'left'; // 常量 align：保存固定配置或一次性派生值
    return ( // 返回当前函数的处理结果
      <section className={`page-block image-text align-${align}`}>{/* 执行当前业务步骤 */}
        {config.image_url ? <img src={hrefOf(config.image_url)} alt={String(config.title ?? '')} loading="lazy" decoding="async" /> : null}
        <div className="image-text-body">{/* 执行当前业务步骤 */}
          {config.title ? <h3>{String(config.title)}</h3> : null}
          {config.body ? <p className="muted">{String(config.body)}</p> : null}
          {config.href ? <a className="link" href={hrefOf(config.href)}>{String(config.link_label ?? '了解更多')}</a> : null}
        </div>
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'announcement') { // 条件分支：按判断结果选择后续处理路径
    return ( // 返回当前函数的处理结果
      <section className="page-block notice">{/* 执行当前业务步骤 */}
        <div className="panel-head">{/* 执行当前业务步骤 */}
          <h3>{String(config.title ?? '公告')}</h3>
          {config.pinned ? <span className="deploy-badge">置顶</span> : null}
        </div>
        <p className="muted">{String(config.body ?? config.text ?? '')}</p>
      </section>
    ); // 执行当前业务步骤
  } // 代码块结束
  if (block.kind === 'product_grid') { // 条件分支：按判断结果选择后续处理路径
    return <ProductGrid />; // 返回当前函数的处理结果
  } // 代码块结束
  return ( // 返回当前函数的处理结果
    <section className="page-block">{/* 执行当前业务步骤 */}
      <div className="panel-head"><h3>{block.kind}</h3><span className="deploy-badge muted">区块</span></div>
    </section>
  ); // 执行当前业务步骤
} // 代码块结束

/** 商品网格区块：直接消费商城接口，完整渲染全部在售商品（不截断）。 */
function ProductGrid() {
  const [products, setProducts] = useState<ShopProduct[]>([]); // 商品全集：接口返回多少就保留多少
  const [loaded, setLoaded] = useState(false); // 是否完成首读：区分骨架与空态
  const [failed, setFailed] = useState(false); // 子块请求失败：与「真的为空」分开
  const [tick, setTick] = useState(0); // 局部重试计数：递增后重跑首读
  useEffect(() => {
    let cancelled = false; // 卸载标记：组件销毁后不再回写
    setFailed(false); // 重试时清掉上一轮失败标记
    // 不在前端截断：商品数量由后台维护，首页区块按实际数量完整展示
    void api.shop.products()
      .then((data) => { if (!cancelled) setProducts(data.products); }) // 回写全集
      .catch(() => { if (!cancelled) setFailed(true); }) // 失败记独立错误态，不与空态混淆
      .finally(() => { if (!cancelled) setLoaded(true); }); // 结束首读
    return () => { cancelled = true; }; // 清理：标记组件已卸载
  }, [tick]);
  if (!loaded) return <section className="page-block"><ListSkeleton count={3} variant="card" /></section>; // 首读未完成：卡片骨架占位
  if (failed) { // 子块失败态：显式错误条 + 局部重试，不再静默回落空数组
    return (
      <section className="page-block">
        <div className="asset-error error-row" role="status">
          <span>商品列表加载失败。</span>
          <button type="button" className="asset-btn ghost small" onClick={() => setTick((n) => n + 1)}>重试</button>
        </div>
      </section>
    );
  }
  if (products.length === 0) return <section className="page-block"><EmptyState kind="cart" title="商城暂无在售商品。" /></section>; // 首读完成且为空：给出明确空态
  return ( // 有商品时完整渲染
    <section className="page-block">{/* 商品区块容器 */}
      <div className="commerce-grid">{/* 商品栅格 */}
        {products.map((product) => (
          <a className="panel product" key={product.code} href={hrefOf('/community?tab=shop')}>{/* 单件商品：整卡可点进社区商城页签（/products 不是已登记路由，旧地址会落 404） */}
            {product.cover_url ? (
              <img
                src={hrefOf(product.cover_url)} // 1x 封面
                srcSet={coverSrcset(product.cover_url)} // 2x 高清档
                alt={product.name}
                width={768} // 固定宽高比：预留空间，避免布局跳动
                height={512}
                loading="lazy" // 屏外懒加载
                decoding="async" // 异步解码
              />
            ) : null}
            <div className="panel-head"><h3>{product.name}</h3><span className="deploy-badge">{formatCurrency(product.price_cents, 'CNY', 'zh-CN')}</span></div>{/* 商品网格不接语言参数：区块文案本身为中文，按中文人民币口径格式化 */}
            <p className="muted">{product.summary}</p>
          </a>
        ))}
      </div>
    </section>
  ); // 商品区块结束
} // ProductGrid 结束

/** 公告数据：社区公告板块最新三帖；失败记独立错误态并支持局部重试。 */
function useAnnouncements(enabled: boolean): { items: CommunityThread[]; failed: boolean; reload: () => void } {
  const [items, setItems] = useState<CommunityThread[]>([]); // 公告条目
  const [failed, setFailed] = useState(false); // 子块请求失败标记
  const [tick, setTick] = useState(0); // 局部重试计数
  useEffect(() => {
    if (!enabled) return undefined; // 条件分支：按判断结果选择后续处理路径
    let cancelled = false; // 可变变量 cancelled：运行过程中会被重新赋值
    setFailed(false); // 重试时清掉上一轮失败标记
    void api.community.threads({ board: 'announce', limit: 3 })
      .then((data) => { if (!cancelled) setItems(data.items); })
      .catch(() => { if (!cancelled) setFailed(true); }); // 失败不静默：保留错误态供子块渲染
    return () => { cancelled = true; }; // 返回当前函数的处理结果
  }, [enabled, tick]);
  return { items, failed, reload: () => setTick((n) => n + 1) }; // 条目 + 失败标记 + 重试入口
} // 代码块结束

/** 页面区块入口。 */
export function PageBlocks({ page, locale = 'zh-CN', hideHero = false }: Props) {
  const [blocks, setBlocks] = useState<PageBlock[]>([]); // 赋值：更新变量 const 的取值
  const [failed, setFailed] = useState(false); // 赋值：更新变量 const 的取值
  const [loaded, setLoaded] = useState(false); // 是否已完成首次读取，避免默认区块闪烁
  const [reloadTick, setReloadTick] = useState(0); // 配置局部重试计数：递增后重跑首读
  const announcements = useAnnouncements(page === 'home' || page === 'forum'); // 常量 announcements：保存固定配置或一次性派生值
  useEffect(() => {
    let cancelled = false; // 可变变量 cancelled：运行过程中会被重新赋值
    setLoaded(false); // 切换页面时重新等待读取
    setBlocks([]); // 清掉上一页区块，避免接口失败时串页
    setFailed(false); // 重置失败标记
    void api.commerce.page(page)
      .then((data) => { if (!cancelled) setBlocks(data.blocks); }) // 正常返回配置
      .catch(() => { if (!cancelled) setFailed(true); }) // 记录失败，用于区分页面兜底策略
      .finally(() => { if (!cancelled) setLoaded(true); }); // 无论成功失败都结束首读
    return () => { cancelled = true; }; // 返回当前函数的处理结果
  }, [page, reloadTick]);
  if (!loaded) return <section className="page-block"><ListSkeleton count={3} variant="card" /></section>; // 首读未完成先给卡片骨架，避免默认区块闪一下又被替换
  // 论坛等页面配置接口失败：显式错误条 + 局部重试，不再静默整页空渲染
  if (failed && blocks.length === 0 && page !== 'home') {
    return (
      <section className="page-block">
        <div className="asset-error error-row" role="status">
          <span>页面区块配置加载失败。</span>
          <button type="button" className="asset-btn ghost small" onClick={() => setReloadTick((n) => n + 1)}>重试</button>
        </div>
      </section>
    );
  }
  // 首页读不到配置或后台清空时用内置默认区块兜底；其余页面保持空渲染
  const sourceBlocks = blocks.length > 0 ? blocks : page === 'home' ? DEFAULT_HOME_BLOCKS : [];
  // 前台按 sort_order 升序渲染（后端已排序，前端再兜底一次，防止乱序配置打乱版面）
  const orderedBlocks = [...sourceBlocks].sort((a, b) => a.sort_order - b.sort_order);
  // 首页顶部聚合头已承担标题 / 副标题，hero 大卡不再重复渲染；其余卡片与公告照常
  const visibleBlocks = hideHero ? orderedBlocks.filter((block) => block.kind !== 'hero') : orderedBlocks;
  const hasAnnouncementBlock = sourceBlocks.some((block) => block.kind === 'announcements'); // 常量 hasAnnouncementBlock：保存固定配置或一次性派生值
  return ( // 返回当前函数的处理结果
    <div className={`page-blocks${page === 'home' ? ' page-blocks-home' : ''}`} data-page={page} data-locale={locale}>{/* 仅首页启用新装修样式，论坛页保持原视觉 */}
      {failed && page === 'home' && ( // 首页配置失败：兜底区块照常渲染，顶部给一条局部重试提示
        <section className="page-block">
          <div className="asset-error error-row" role="status">
            <span>站点区块配置加载失败，当前展示默认内容。</span>
            <button type="button" className="asset-btn ghost small" onClick={() => setReloadTick((n) => n + 1)}>重试</button>
          </div>
        </section>
      )}
      {visibleBlocks.map((block) => <Block block={block} key={block.id} />)}
      {hasAnnouncementBlock && announcements.failed && announcements.items.length === 0 ? ( // 公告子块失败态：显式错误 + 局部重试，不再静默空列表
        <section className="page-block">
          <div className="asset-error error-row" role="status">
            <span>公告列表加载失败。</span>
            <button type="button" className="asset-btn ghost small" onClick={() => announcements.reload()}>重试</button>
          </div>
        </section>
      ) : hasAnnouncementBlock && announcements.items.length > 0 ? (
        <section className="page-block">{/* 执行当前业务步骤 */}
          <div className="panel-head"><h3>社区公告</h3></div>
          <ul className="plain-list">{/* 执行当前业务步骤 */}
            {announcements.items.map((thread) => (
              <li className="deploy-row" key={thread.id}>{/* 执行当前业务步骤 */}
                <a className="link" href={`${baseOf()}community?thread=${encodeURIComponent(thread.id)}`}>{thread.title}</a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  ); // 执行当前业务步骤
} // 代码块结束
