/**
 * 构建脚本：把 src/worker.ts 打成单文件 `dist/_worker.js`。
 *
 * Cloudflare Pages 高级模式要求输出目录里有一份 `_worker.js`，它必须自带全部依赖
 * （Pages 不会替你解析 node_modules），所以这里用 esbuild 做完整打包。
 * 目标定 es2022 + 纯 ESM，避免注入 Node 垫片。
 */

import { build } from 'esbuild'; // 打包器
import { mkdir, writeFile } from 'node:fs/promises'; // 目录与清单文件
import { dirname, resolve } from 'node:path'; // 路径解析
import { fileURLToPath } from 'node:url'; // ESM 下取当前文件目录

const here = dirname(fileURLToPath(import.meta.url)); // 包根目录
const outDir = resolve(here, 'dist'); // Pages 输出目录

await mkdir(outDir, { recursive: true }); // 确保目录存在

await build({
  entryPoints: [resolve(here, 'src/worker.ts')], // 单一入口
  outfile: resolve(outDir, '_worker.js'), // Pages 高级模式文件名
  bundle: true, // 打包全部依赖
  format: 'esm', // Workers 只支持 ESM
  target: 'es2022', // 现代语法，platform 原生支持
  platform: 'neutral', // 不注入 Node 内建
  minify: false, // 保留可读性，便于线上排障（体积远低于 25MB 上限）
  sourcemap: false, // Workers 不需要外部 sourcemap
  banner: { js: '// Mim API · Cloudflare Pages Functions 构建产物（由 services/mim-api-cf/build.mjs 生成）' }, // 产物标识
  logLevel: 'info', // 打印产物大小
});

// 路由清单：明确声明只有 /api/v1/* 与探针走 Functions，其余交给静态资源（本项目无静态资源，保留兜底）
await writeFile(
  resolve(outDir, '_routes.json'),
  JSON.stringify({ version: 1, include: ['/api/*', '/health', '/healthz', '/ready'], exclude: [] }, null, 2),
  'utf8',
);

console.log('✅ 构建完成：dist/_worker.js + dist/_routes.json');
