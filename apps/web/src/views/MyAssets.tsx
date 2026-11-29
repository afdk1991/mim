/**
 * 我的资产（2026-11-16）：个人中心页签，列出已购资产与访问方式。
 * 需登录：路由层 account 视图本身要求会话，接口 /assets/mine/list 也要求登录。
 */

import { useEffect, useState } from 'react'; // 状态与副作用
import { formatCurrency, type Locale } from '@mim/i18n'; // 语言类型 + 金额格式化单一实现
import { errorText } from '../api'; // 统一错误文案
import { assetUrl, fetchMyAssets, type AssetKind, type MyAssetItem } from '../api/assets'; // 资产端点
import { coverSrcset } from '../api/request.js'; // catalog 封面 2x 档派生
import { navigatePath, pathOf } from '../router'; // 站内深链接
import { EmptyState } from '../empty-state'; // 空态共享组件：插图 + 标题 + 说明
import { ListSkeleton } from '../components/list-skeleton'; // 列表骨架统一组件
import './community-assets.css'; // 与资产列表 / 详情共用同一份样式

const KIND_LABEL: Record<AssetKind, { zh: string; en: string }> = { // 类型展示名
  article: { zh: '付费阅读', en: 'Article' }, // 文章型资产
  download: { zh: '下载资源', en: 'Download' }, // 可下载资源
  gallery: { zh: '图集', en: 'Gallery' }, // 图集
  video: { zh: '视频', en: 'Video' }, // 视频
}; // 类型展示名结束

/** 实付金额文案：0 显示「免费获取」，其余统一交给 formatCurrency。 */
function amountLabel(cents: number, isZh: boolean): string { // 金额格式化
  if (cents <= 0) return isZh ? '免费获取' : 'Free'; // 免费资产不显示金额
  return formatCurrency(cents, 'CNY', isZh ? 'zh-CN' : 'en-US'); // 金额格式化不再手工拼「¥」
} // amountLabel 结束

/** 我拥有的资产：首页页长（与后端默认 50 / 上限 100 对齐）。 */
const MY_ASSET_LIMIT = 50;

export function MyAssets({ locale }: { locale: Locale }) { // 个人中心「我的资产」页签
  const isZh = locale !== 'en-US'; // 是否中文
  const [items, setItems] = useState<MyAssetItem[]>([]); // 已购资产
  const [total, setTotal] = useState(0); // 本人购买总数（真实 COUNT）
  const [loading, setLoading] = useState(true); // 加载态
  const [error, setError] = useState(''); // 首读错误文案
  const [moreBusy, setMoreBusy] = useState(false); // 加载更多忙碌态：防重复点击
  const [moreError, setMoreError] = useState(''); // 翻页独立错误：不影响已渲染清单
  const [reloadTick, setReloadTick] = useState(0); // 重试计数：递增后重新拉取

  useEffect(() => { // 挂载时拉取第一页；locale / 重试计数变化重新请求
    let alive = true; // 卸载后不再写状态
    setLoading(true); // 进入加载态
    fetchMyAssets({ limit: MY_ASSET_LIMIT }) // 需登录：401 由统一出口触发续期 / 登出
      .then((res) => { if (alive) { setItems(res.items); setTotal(res.total); setError(''); setMoreError(''); } }) // 成功：写入清单、回读总数并清空错误
      .catch((err) => { if (alive) setError(errorText(locale, err)); }) // 失败：统一错误文案
      .finally(() => { if (alive) setLoading(false); }); // 无论成败都退出加载
    return () => { alive = false; }; // 卸载时置灰，防止竞态
  }, [locale, reloadTick]); // effect 依赖：语言切换 / 重试计数变化重拉第一页

  /** 加载更多：按已加载条数取下一页，主键去重追加并回写最新 total；失败只记独立错误条。 */
  async function loadMore() {
    if (moreBusy) return; // 防重复点击
    setMoreBusy(true); // 进入忙碌态
    setMoreError(''); // 清掉上一轮翻页错误
    try { // 下一页请求开始
      const res = await fetchMyAssets({ limit: MY_ASSET_LIMIT, offset: items.length }); // 下一页
      setItems((prev) => { const seen = new Set(prev.map((item) => `${item.code}-${item.created_at}`)); return [...prev, ...res.items.filter((item) => !seen.has(`${item.code}-${item.created_at}`))]; }); // 去重追加（同码可重复购买，含时间戳）
      setTotal(res.total); // 回写最新总数
    } catch (err) { // 翻页失败分支：已渲染清单不动
      setMoreError(errorText(locale, err)); // 翻页失败：统一文案，已渲染清单不动
    } finally { // 忙碌态复位分支
      setMoreBusy(false); // 退出忙碌态
    } // finally 结束
  } // loadMore 结束

  return ( // 渲染页签
    <section className="asset-mine"> {/* 页签根容器 */}
      {/* 说明条：讲清「能打开就打开，不能打开回详情」，右侧给出逛商店入口 */}
      <div className="asset-mine-head"> {/* 说明条容器 */}
        <p className="asset-sub"> {/* 一句话说明 */}
          {isZh ? '已购资产可直接打开或下载；未提供文件的资产可回到详情页查看完整内容。' : 'Open or download your purchases. Assets without a file stay available in their detail page.'} {/* 中英文案 */}
        </p> {/* 说明结束 */}
        <button type="button" className="asset-btn ghost" onClick={() => navigatePath(pathOf('community', 'assets'))}> {/* 去资产商店 */}
          {isZh ? '去资产商店' : 'Browse assets'} {/* 按钮文案 */}
        </button> {/* 按钮结束 */}
      </div> {/* 说明条结束 */}

      {/* 三态互斥：加载 → 错误 → 空列表，其余渲染已购清单 */}
      {loading ? <ListSkeleton count={4} variant="row" /> : null} // 首屏行骨架：与真实清单同表面，加载完成原位替换
      {error ? ( // 错误条：重试递增 reloadTick 重新拉取我的资产
        <div className="asset-error error-row" role="status">
          <span>{error}</span>
          <button type="button" className="asset-btn ghost small" onClick={() => setReloadTick((tick) => tick + 1)}>{isZh ? '重试' : 'Retry'}</button>
        </div>
      ) : null}
      {/* 翻页错误态：加载更多失败时独立提示，已渲染清单保留；重试重跑下一页 */}
      {moreError && !error ? (
        <div className="asset-error error-row" role="status"> {/* 翻页错误条容器 */}
          <span>{moreError}</span>
          <button type="button" className="asset-btn ghost small" onClick={() => void loadMore()}>{isZh ? '重试' : 'Retry'}</button>
        </div>
      ) : null}
      {!loading && !error && items.length === 0 ? ( // 空态：给出可执行的下一步
        <EmptyState kind="order" title={isZh ? '还没有购买过资产' : 'No purchases yet'} hint={isZh ? '去资产商店看看付费阅读、下载资源与图集。' : 'Explore articles, downloads and galleries in the asset store.'} />
      ) : null}

      {/* 已购清单：行内三块（封面 / 文字 / 操作），窄屏自动折行 */}
      <ul className="asset-mine-list"> {/* 清单容器 */}
        {items.map((item) => ( // 每行对应一次购买记录
          <li key={`${item.code}-${item.created_at}`} className="asset-mine-item"> {/* 单条购买记录 */}
            {/* 缩略封面：无封面时退化为类型名 */}
            <span className="asset-mine-cover"> {/* 封面容器 */}
              {item.cover_url ? <img src={assetUrl(item.cover_url)} srcSet={coverSrcset(item.cover_url)} alt={`${item.title} 封面`} loading="lazy" decoding="async" /> : <span>{KIND_LABEL[item.kind][isZh ? 'zh' : 'en']}</span>} {/* 有图用图，无图占位 */}
            </span> {/* 封面容器结束 */}
            {/* 文字区：类型、标题、简介、实付金额与购买时间 */}
            <div className="asset-mine-body"> {/* 文字区容器 */}
              <span className="asset-kind">{KIND_LABEL[item.kind][isZh ? 'zh' : 'en']}</span> {/* 类型 */}
              <strong>{item.title}</strong> {/* 标题 */}
              <span className="asset-summary">{item.summary}</span> {/* 简介 */}
              <span className="asset-meta"> {/* 元信息行 */}
                <span>{amountLabel(item.amount_cents, isZh)}</span> {/* 实付金额 */}
                <span>{new Date(item.created_at).toLocaleDateString()}</span> {/* 购买时间 */}
              </span> {/* 元信息结束 */}
            </div> {/* 文字区结束 */}
            {/* 操作区：有文件直链就给「打开 / 下载」，始终保留回详情页的入口 */}
            <div className="asset-mine-actions"> {/* 操作区容器 */}
              {item.file_url ? ( // 仅当服务端下发了访问地址；下载前二次确认，复用前台既有 confirm 口径
                <a
                  className="asset-btn primary"
                  href={assetUrl(item.file_url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => { // 未确认则拦截跳转，避免误触新标签打开外部文件
                    if (!window.confirm(isZh ? '将在新标签页打开下载文件，是否继续？' : 'Open the download in a new tab?')) event.preventDefault();
                  }}
                > {/* 文件直链 */}
                  {isZh ? '打开 / 下载' : 'Open / download'} {/* 按钮文案 */}
                </a> // 直链结束
              ) : null}
              <button type="button" className="asset-btn ghost" onClick={() => navigatePath(pathOf('community', `assets/${encodeURIComponent(item.code)}`))}> {/* 回详情页 */}
                {isZh ? '查看内容' : 'View asset'} {/* 按钮文案 */}
              </button> {/* 按钮结束 */}
            </div> {/* 操作区结束 */}
          </li> // 单条记录结束
        ))}
      </ul> {/* 清单容器结束 */}

      {/* 加载更多：已取完总数时不再渲染入口；翻页失败由上方独立错误条兜底 */}
      {!loading && !error && items.length > 0 && items.length < total && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}> {/* 按钮居中行容器 */}
          <button type="button" className="asset-btn ghost" disabled={moreBusy} onClick={() => void loadMore()}>
            {moreBusy ? (isZh ? '加载中…' : 'Loading…') : (isZh ? '加载更多' : 'Load more')}
          </button>
        </div>
      )}
    </section> // 页签根容器结束
  ); // return 结束
} // MyAssets 结束
