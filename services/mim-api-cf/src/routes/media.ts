/**
 * 媒体存储抽象路由（阶段 5：R2 就绪前诚实兜底）。
 *
 * 契约：
 *   - `POST /media/presign`：登录后按 MIME / 大小白名单校验，签发上传预签名；
 *     存储未接入时显式 503，绝不返回伪造 URL；
 *   - `GET /media/objects/*`：对象读取入口；未接入存储时统一 404（与 /mall/img/:file、
 *     /site/assets/:file 口径一致），待 R2 接入后改为 302 跳到签名地址。
 */

import { Hono } from 'hono'; // 路由容器
import type { Context } from 'hono'; // 上下文类型
import { AppError, uuidv7 } from '@mim/core-domain'; // 统一业务异常与时间有序主键
import { storageAvailable, storageFor } from '../storage.js'; // 存储抽象：可用性探测与适配器
import type { AppEnv, AuthUser } from '../types.js'; // 上下文类型与登录用户视图

/** 图片 MIME 白名单：常见位图格式，其余类型一律拒绝 */
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
/** 视频 MIME 白名单：常见容器格式，其余类型一律拒绝 */
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska']);

/** 图片大小上限：10MB（10 × 1024 × 1024 字节） */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 视频大小上限：200MB（200 × 1024 × 1024 字节） */
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;

/** MIME → 对象键扩展名映射：让回源 / CDN 能按后缀识别内容 */
const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg', // JPEG 位图
  'image/png': '.png', // PNG 位图
  'image/gif': '.gif', // GIF 动图
  'image/webp': '.webp', // WebP 位图
  'image/avif': '.avif', // AVIF 位图
  'image/bmp': '.bmp', // BMP 位图
  'video/mp4': '.mp4', // MP4 容器
  'video/webm': '.webm', // WebM 容器
  'video/quicktime': '.mov', // QuickTime 容器
  'video/x-matroska': '.mkv', // Matroska 容器
};

/** 取登录用户：门禁层已粗拦，handler 再兜底一次，缺凭证显式 401 */
function requireUser(c: Context<AppEnv>): AuthUser {
  const user = c.get('user'); // 上下文变量由门禁中间件写入
  if (!user) throw new AppError('AUTH_UNAUTHORIZED', '缺少登录凭证'); // 无用户视图直接拒绝
  return user; // 返回最小用户视图
}

/** 解析 JSON 请求体：非法 / 非对象抛 400 */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json(); // 读取 JSON 体
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>; // 对象即接受
  } catch {
    // 落到下方统一报错
  }
  throw new AppError('VALIDATION_FAILED', '请求体必须是 JSON 对象'); // 非 JSON / 数组 / 空体
}

/** 对象键安全校验：拒绝路径穿越、绝对路径与反斜杠，防越权读写任意前缀 */
function assertSafeKey(key: string): void {
  if (!key || key.includes('..') || key.startsWith('/') || key.includes('\\')) {
    throw new AppError('VALIDATION_FAILED', '对象键非法', { key }); // 穿越 / 绝对路径 / 反斜杠一律拒绝
  }
}

export const mediaRouter = new Hono<AppEnv>();

/** POST /media/presign — 签发上传预签名（白名单校验 + 适配器签发） */
mediaRouter.post('/media/presign', async (c) => {
  const user = requireUser(c); // 登录态兜底校验：匿名写操作必须 401
  const body = await bodyOf(c); // 解析请求体

  const mime = String(body.mime ?? '').trim().toLowerCase(); // 归一 MIME 去空白
  if (!mime) throw new AppError('VALIDATION_FAILED', '缺少文件类型 mime', { field: 'mime' }); // MIME 必填
  const isImage = IMAGE_MIMES.has(mime); // 是否图片
  const isVideo = VIDEO_MIMES.has(mime); // 是否视频
  if (!isImage && !isVideo) {
    throw new AppError('VALIDATION_FAILED', '不支持的文件类型', { mime }); // 白名单外类型 400
  }

  const sizeBytes = typeof body.size_bytes === 'number' && Number.isFinite(body.size_bytes) ? body.size_bytes : null; // 大小可空
  const maxBytes = isImage ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES; // 按类型取上限
  if (sizeBytes !== null && sizeBytes > maxBytes) {
    throw new AppError('VALIDATION_FAILED', isImage ? '图片不能超过 10MB' : '视频不能超过 200MB', { size_bytes: sizeBytes, max_bytes: maxBytes }); // 超限 400
  }

  // 键首段固定 user_id，路径天然隔离租户；扩展名按 MIME 反推
  const key = `${user.id}/uploads/${uuidv7()}${EXT_BY_MIME[mime] ?? ''}`;
  assertSafeKey(key); // 双保险：拼装结果再过一遍安全校验

  if (!storageAvailable(c.env)) {
    // 存储未接入：诚实 503，不返回任何伪造地址；details 带键与 MIME 便于排障
    throw new AppError('STORAGE_NOT_CONFIGURED', '对象存储未接入（R2 令牌缺写权限）', { key, mime });
  }

  const adapter = storageFor(c.env); // 取适配器（绑定已挂载）
  const presigned = await adapter.presignPut(key, mime); // 签发上传地址与请求头

  return c.json({
    adapter: 'r2', // 绑定存在时按 R2 通道标记；后续接入 S3 在此区分
    key, // 对象键，后续消息附件 / 入库都引用它
    url: presigned.url, // 直传 PUT 地址
    headers: presigned.headers, // 直传需携带的请求头
    expires_in: presigned.expires_in, // 签名有效期（秒）
  });
});

/** GET /media/objects/* — 对象读取入口（未接入存储统一 404，待 R2 接入后改 302 签名跳转） */
mediaRouter.get('/media/objects/*', async (c) => {
  // 直接从路径还原对象键：通配段允许包含斜杠，避免依赖路由参数命名造成空键误判
  const pathname = new URL(c.req.url).pathname; // 取去查询串的路径
  const prefix = '/api/v1/media/objects/'; // 挂载前缀（app.ts 中 router 挂在 /api/v1）
  const rawKey = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : ''; // 截出对象键段
  const key = decodeURIComponent(rawKey); // 还原 URL 编码后的键
  assertSafeKey(key); // 路径穿越校验

  if (!storageAvailable(c.env)) {
    // 与 /mall/img/:file、/site/assets/:file 同口径：边缘运行时无本地文件系统、无对象存储，
    // 合法键同样回 404，不泄漏对象是否存在；待 R2 接入后在此改为 302 跳到签名下载地址。
    throw new AppError('NOT_FOUND', '对象不存在', { key });
  }

  const adapter = storageFor(c.env); // 取适配器
  const head = await adapter.head(key); // 先探测存在性，避免为不存在对象签地址
  if (!head) throw new AppError('NOT_FOUND', '对象不存在', { key }); // 未命中 404

  const download = await adapter.presignGet(key); // 命中后签发短时下载地址
  // 预留：R2 接入后在此 c.redirect(download.url, 302)；当前阶段绑定存在分支同样先回 404 兜底
  return c.json({ key, url: download.url, expires_in: download.expires_in, size: head.size, contentType: head.contentType });
});
