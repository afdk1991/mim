/**
 * 把独立管理后台产物并入用户端静态站（`apps/web/dist/admin/`）。
 *
 * 背景：管理后台 `apps/admin` 是独立 Vite 应用（`base: './'`，产物可挂任意子路径），
 * 但静态分发平台（Cloudflare Pages / GitHub Pages / Vercel / Netlify）只发布 `apps/web/dist` 一个目录。
 * 若不做合并，`/admin/` 会落回用户端 SPA 的 404 页，后台入口等于消失。
 *
 * 本脚本做三件事，且每一步都强校验，避免「合并了但实际是空壳」：
 *   1. 校验 `apps/admin/dist/index.html` 存在且带 `noindex`（后台不得被搜索引擎收录）；
 *   2. 清空并重建 `apps/web/dist/admin/`，整目录拷贝后台产物（含 assets 子目录）；
 *   3. 回读校验：`admin/index.html` 仍带 `noindex`、且引用 `assets/` 脚本/样式。
 *
 * 用法：先构建后台，再执行本脚本：
 *   pnpm --filter @mim/admin build && node scripts/embed-admin.mjs
 * 退出码：0 成功；1 任一校验失败（CI 会因此变红，不放行假合并）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'; // 文件系统操作：拷贝、探测、读取、清理
import { dirname, join, resolve } from 'node:path'; // 路径拼接与绝对化
import { fileURLToPath } from 'node:url'; // 把模块 URL 还原成文件路径

/**
 * 递归拷贝目录（自实现，不走 `fs.cpSync`）。
 * 2026-12-04 实测：本机 Windows + Node 22 下 `cpSync` 对含二进制字体/图片的目录会直接崩进程
 * （退出码 -1073740791 / 0xC0000409），因此改为逐文件 copyFileSync，稳定且可定位。
 */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true }); // 目标目录先建出来（已存在不报错）
  for (const entry of readdirSync(from)) { // 逐项遍历源目录
    const source = join(from, entry); // 源路径
    const target = join(to, entry); // 目标路径
    if (statSync(source).isDirectory()) { // 子目录：递归
      copyTree(source, target); // 继续下层
    } else { // 普通文件：直接复制内容
      copyFileSync(source, target); // 覆盖写入
    }
  }
}

// 仓库根目录：本脚本位于 `<root>/scripts/`，向上一层即根
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 后台产物目录
const ADMIN_DIST = join(ROOT, 'apps', 'admin', 'dist');
// 用户端产物目录（静态分发平台发布的正是这个目录）
const WEB_DIST = join(ROOT, 'apps', 'web', 'dist');
// 合并后的目标目录：挂在用户站点的 /admin/ 子路径下
const TARGET = join(WEB_DIST, 'admin');

/** 打印一行带状态前缀的日志，便于 CI 日志检索 */
function log(message) {
  console.log(`[embed-admin] ${message}`); // 统一前缀
}

// 前置条件 1：后台产物必须已构建
if (!existsSync(join(ADMIN_DIST, 'index.html'))) {
  console.error('[embed-admin] 缺少 apps/admin/dist/index.html：请先执行 pnpm --filter @mim/admin build'); // 明确提示构建顺序
  process.exit(1); // 直接失败，不生成半成品
}

// 前置条件 2：用户端产物必须已构建
if (!existsSync(join(WEB_DIST, 'index.html'))) {
  console.error('[embed-admin] 缺少 apps/web/dist/index.html：请先执行 pnpm --filter @mim/web build'); // 同上
  process.exit(1); // 直接失败
}

// 读取后台首页文本：后面两处校验都基于它
const adminHtml = readFileSync(join(ADMIN_DIST, 'index.html'), 'utf8');

// 校验 1：后台首页必须声明 noindex / nofollow
if (!/noindex/i.test(adminHtml)) {
  console.error('[embed-admin] apps/admin/dist/index.html 缺少 noindex，拒绝发布可被收录的后台入口'); // 安全约束
  process.exit(1); // 失败退出
}

// 清空旧的合并目录：避免上一次构建遗留的哈希文件混进本次产物
rmSync(TARGET, { recursive: true, force: true });

// 整目录拷贝：保留 assets 子目录与相对路径引用（后台 base 为 './'）
copyTree(ADMIN_DIST, TARGET);

// 校验 2：拷贝后回读，确认首页与静态资源都在位
const copiedHtml = readFileSync(join(TARGET, 'index.html'), 'utf8'); // 回读目标首页
if (!/noindex/i.test(copiedHtml)) {
  console.error('[embed-admin] 合并后的 admin/index.html 丢失 noindex'); // 拷贝异常
  process.exit(1); // 失败退出
}

// 统计 assets 目录文件数：后台产物必须有脚本 / 样式
const assetDir = join(TARGET, 'assets');
const assetCount = existsSync(assetDir) ? readdirSync(assetDir).length : 0; // 目录不存在时按 0 计
if (assetCount === 0) {
  console.error('[embed-admin] 合并后的 admin/assets 为空，产物不完整'); // 空壳拦截
  process.exit(1); // 失败退出
}

// 校验 3：首页必须引用 assets/ 下的资源（相对路径形态 <script src="./assets/...">）
if (!/assets\//.test(copiedHtml)) {
  console.error('[embed-admin] admin/index.html 未引用 assets/，疑似未构建或基址配置异常'); // 基址排查提示
  process.exit(1); // 失败退出
}

log(`合并完成：${TARGET}（assets ${assetCount} 个文件）`); // 成功日志
