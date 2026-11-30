// SEO 规范链接与可索引视图的单一真源：首页 / 社区 / 圈子 / 合规页对爬虫开放，
// 个人中心 / 收银台 / 支付回跳 / 登录 / 404 属私域或空结果页，不进入 sitemap 与 canonical。
import { VIEW_SEGMENTS } from '../router.js'; // 视图→路径段映射：与地址栏唯一真源保持同步
import type { AppView } from '../router.js'; // 仅类型：视图标识枚举

// 应对外收录的公开视图：低频更新、匿名可读、无个人数据（动静结合中的「静」那部分）
export const INDEXABLE_VIEWS: readonly AppView[] = [
  'home', // 门户首页
  'community', // 社区与变现（论坛 / 公告 / 知识付费，匿名可读）
  'circles', // 圈子清单（匿名可读，写操作才需登录）
  'legal', // 合规静态页（隐私 / 协议 / 退款 / 帮助）
]; // 清单结束

// 合规页四类子路径段：/legal/<kind> 与 router 的 LEGAL_KINDS 一一对应
export const LEGAL_SEGMENTS: readonly string[] = ['privacy', 'terms', 'refund', 'help'];

/**
 * 生成规范链接（canonical）：origin + 挂载前缀 + 视图段，剔除 query / hash。
 * 首页特殊处理指向站点根（`/`），其余视图用 VIEW_SEGMENTS 的真实段，保证一页一 URL。
 * @param view 当前视图标识
 * @param origin 站点源（window.location.origin，适配各托管平台域名）
 * @param base 挂载前缀（baseOf()：根部署 '/' 或 GitHub Pages '/mim/'）
 */
export function canonicalUrl(view: AppView, origin: string, base = '/'): string {
  const cleanOrigin = origin.replace(/\/+$/, ''); // 去除 origin 尾部斜杠，避免双斜杠
  const cleanBase = base === '/' ? '' : `/${base.replace(/^\/+|\/+$/g, '')}`; // 根部署不加前缀，子路径部署保留单层
  const seg = view === 'home' ? '' : `/${VIEW_SEGMENTS[view]}`; // 首页指向站点根，其余用真实路径段
  return `${cleanOrigin}${cleanBase}${seg || '/'}`; // 拼接并兜底根路径
} // canonicalUrl 结束

/**
 * 生成 sitemap 的 URL 清单：公开视图 + 四类合规子页，均用生产权威域名。
 * 与 INDEXABLE_VIEWS 同源，避免 sitemap 与运行时收录口径漂移。
 * @param origin 站点源（构建 / 生成 sitemap 时传入生产域名）
 */
export function sitemapUrls(origin: string): string[] {
  const base = canonicalUrl('home', origin); // 首页根 URL
  const roots = INDEXABLE_VIEWS.map((v) => canonicalUrl(v, origin)); // 各公开视图根 URL
  const legal = LEGAL_SEGMENTS.map((k) => `${canonicalUrl('legal', origin)}/${k}`); // 合规四类子页
  return [...new Set([base, ...roots, ...legal])]; // 去重：home 根与 roots[0] 相同
} // sitemapUrls 结束
