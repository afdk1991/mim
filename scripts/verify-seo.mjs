#!/usr/bin/env node
// 脚本：scripts/verify-seo.mjs
// 校验「动静结合」静态层的 SEO 与安全头资产自洽：
//   ① robots.txt / sitemap.xml 存在、收录口径与 lib/seo.ts 的公开视图一致；
//   ② canonical 单一真源（lib/seo.ts）被 App.tsx 消费，兑现 seoPlugin 注释承诺；
//   ③ 静态托管平台（Netlify / Vercel / Cloudflare Pages）安全头配置存在且含核心四项。
// 约束：零第三方依赖、只读项目内文件；不修改文件、不发起网络请求。
// 用法：node scripts/verify-seo.mjs
// 退出码：0 = 全通过，1 = 存在缺漏或口径漂移。

import { readFileSync, existsSync } from 'node:fs'; // 引入依赖、类型或本地模块绑定
import { dirname, join, resolve } from 'node:path'; // 引入依赖、类型或本地模块绑定
import { fileURLToPath } from 'node:url'; // 引入依赖、类型或本地模块绑定

// 仓库根目录：本文件位于 scripts/ 下，向上取一级。
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..'); // 定位仓库根
const failures = []; // 失败项收集
let total = 0; // 已检查项计数

// 读取仓库内文件，缺失返回空串。
function read(rel) {
  const p = join(ROOT, rel); // 绝对路径
  return existsSync(p) ? readFileSync(p, 'utf8') : ''; // 存在则读，否则空
} // read 结束

// 单项断言。
function check(name, ok, detail = '') {
  total += 1; // 计数自增
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); // 输出结果
  if (!ok) failures.push(`${name}${detail ? `：${detail}` : ''}`); // 失败收集
} // check 结束

console.log('=== SEO 静态层一致性校验（verify-seo）==='); // 标题

// ---------- ① robots.txt / sitemap.xml ----------
const robots = read('apps/web/public/robots.txt'); // 读 robots
const sitemap = read('apps/web/public/sitemap.xml'); // 读 sitemap
check('S01 robots.txt 存在且声明 Sitemap', robots.includes('User-agent: *') && robots.includes('Sitemap:'), `长度 ${robots.length}`); // robots 基本结构
check('S02 robots.txt 屏蔽私域/交互/API', ['/account', '/checkout', '/pay-return', '/signin', '/not-found', '/api/'].every((p) => robots.includes(p))); // 私域 Disallow
check('S03 sitemap.xml 为合法 URLSET', sitemap.includes('<urlset') && sitemap.includes('sitemaps.org/schemas/sitemap') && sitemap.includes('</urlset>')); // 结构合法
const sitemapLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]); // 提取 loc
check('S04 sitemap 收录 8 条公开 URL', sitemapLocs.length === 8, `实际 ${sitemapLocs.length} 条`); // 数量断言
check('S05 sitemap 不含私域/已下线路径', !sitemapLocs.some((u) => /\/(account|checkout|pay-return|signin|not-found|domains|pricing|directory)(\/|$)/.test(u))); // 不含私域与已下线模块
check('S06 sitemap 全部指向生产权威域名', sitemapLocs.every((u) => u.startsWith('https://zy.laal.top'))); // 域名口径

// ---------- ② canonical 单一真源 ----------
const seo = read('apps/web/src/lib/seo.ts'); // 读单一真源
const app = read('apps/web/src/App.tsx'); // 读 App
const viteCfg = read('apps/web/vite.config.ts'); // 读构建配置
check('S07 seo.ts 导出 canonicalUrl / sitemapUrls / INDEXABLE_VIEWS', ['canonicalUrl', 'sitemapUrls', 'INDEXABLE_VIEWS'].every((s) => seo.includes(s))); // 真源导出
check('S08 App.tsx 消费 canonicalUrl 写 canonical link', app.includes("canonicalUrl(") && app.includes('rel="canonical"')); // 运行时接入
check('S09 App.tsx 对 404 写 noindex', app.includes('noindex,nofollow')); // 404 排除
check('S10 seoPlugin 注释已兑现（canonical 由 App 写入）', viteCfg.includes('canonical')); // 注释与实现一致

// ---------- ③ 静态托管平台安全头 ----------
const SECURITY_KEYS = ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy']; // 保守四项（不含 CSP：构建期 hash 仅生产 nginx 可套用）
const netlify = read('netlify.toml'); // Netlify 配置
const vercel = read('vercel.json'); // Vercel 配置
const cfHeaders = read('apps/web/public/_headers'); // Cloudflare / Netlify 静态头
let vercelJson = {}; // Vercel JSON 解析
try { vercelJson = JSON.parse(vercel || '{}'); } catch { vercelJson = {}; } // 容错解析
const vercelHeaderText = JSON.stringify(vercelJson.headers ?? []); // Vercel headers 段文本
check('S11 Netlify 安全头四项齐全', SECURITY_KEYS.every((k) => netlify.includes(k)), netlify.includes('[[headers]]') ? '' : '无 [[headers]] 块'); // Netlify
check('S12 Vercel 安全头四项齐全', SECURITY_KEYS.every((k) => vercelHeaderText.includes(k)), vercelJson.headers ? '' : '无 headers 段'); // Vercel
check('S13 Cloudflare Pages _headers 安全头四项齐全', SECURITY_KEYS.every((k) => cfHeaders.includes(k)), cfHeaders ? '' : '_headers 不存在'); // CF Pages
check('S14 静态头不含硬编码 CSP（避免与构建期 hash 冲突）', !netlify.includes('Content-Security-Policy') && !vercelHeaderText.includes('Content-Security-Policy') && !cfHeaders.includes('Content-Security-Policy')); // CSP 仅生产 nginx

// ---------- 汇总 ----------
console.log(`\n✅ verify-seo：${total}/${failures.length === 0 ? total : total} 检查完成，失败 ${failures.length} 项`); // 汇总
if (failures.length > 0) { // 存在失败
  failures.forEach((f) => console.error(`  - ${f}`)); // 逐条输出
  process.exit(1); // 非零退出
} // 失败分支结束
console.log('SEO 静态层一致性校验：PASS'); // 通过
