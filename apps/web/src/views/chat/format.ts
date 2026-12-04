/**
 * 聊天视图纯函数与常量（2026-11-25 由 Chat.tsx 拆分）：
 * 时间 / 体积 / 预览摘要 / 发送状态文案，以及撤回窗口与表情候选。
 * 不依赖 React 与接口请求，便于单测与多视图复用。
 */

// IM 消息类型：摘要与状态判定复用同一结构
import type { ImMessage } from '../../api';

/** 撤回窗口：2 分钟，与后端保持一致（仅用于前端是否显示「撤回」按钮） */
export const RECALL_WINDOW_MS = 120000; // 毫秒

/** 表情面板候选：纯本地插入 Unicode 字符，不依赖表情包服务 */
export const CHAT_EMOJIS = ['😀', '😄', '😅', '😂', '🤣', '😊', '😍', '🤔', '😐', '😭', '😡', '👍', '👏', '🙏', '🎉', '❤️', '🔥', '✅', '❌', '👌'];

/** 格式化时间戳为 HH:mm */
export function formatTime(iso: string): string {
  try { // 异常捕获起点：包裹可能抛出错误的操作
    const d = new Date(iso); // 解析 ISO 时间
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); // 取时分
  } catch { // 捕获异常并转成本地化提示
    return ''; // 解析失败返回空
  } // 代码块结束
}

/** 字节数格式化：文件气泡展示 1.2 MB 这类可读体积 */
export function formatBytes(size: number | null | undefined): string {
  if (!size || size <= 0) return ''; // 缺失或 0 不展示
  const units = ['B', 'KB', 'MB', 'GB']; // 单位阶梯
  let value = size; // 逐级换算
  let index = 0; // 当前单位下标
  while (value >= 1024 && index < units.length - 1) { // 循环：条件成立时重复执行循环体
    value /= 1024; // 换算到更大单位
    index += 1; // 单位前移
  } // 换算循环结束
  return `${value.toFixed(1)} ${units[index]}`; // 保留一位小数
}

/** 文本消息折叠阈值：超过该长度的气泡默认收起为首段，提供「展开 / 收起」切换 */
export const COLLAPSE_THRESHOLD = 120;

/** 行内链接正则：仅匹配 http / https 开头、到空白为止的片段，与社区正文链接口径一致 */
const LINK_RE = /https?:\/\/[^\s]+/g;

/** 文本片段：普通文本原样展示；link 片段以安全新标签外链渲染 */
export interface TextSegment {
  kind: 'text' | 'link'; // 片段类型
  value: string; // 原始片段文本
  url?: string; // link 片段的跳转地址（http/https 才置位）
}

/** 判断链接是否为安全外链：只放行 http / https，拦截 javascript: / data: 等伪协议 */
export function isSafeLink(url: string): boolean {
  return /^https?:\/\//i.test(url); // 协议小写归一后做前缀判定
}

/**
 * 把纯文本消息切成「普通文本 / 外链」片段，供气泡逐段渲染。
 * 非 http/https 命中不生成 link 片段，按普通文本展示，避免伪协议注入。
 * @param text 消息正文
 */
export function splitTextSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = []; // 输出片段列表
  let last = 0; // 上一链接后的文本起点
  // 循环体：逐项处理集合元素
  for (const match of text.matchAll(LINK_RE)) {
    const url = match[0]; // 命中片段
    const index = match.index ?? 0; // 命中位置
    if (index > last) segments.push({ kind: 'text', value: text.slice(last, index) }); // 链接前的普通文本
    segments.push(isSafeLink(url) ? { kind: 'link', value: url, url } : { kind: 'text', value: url }); // 安全链接才挂 href
    last = index + url.length; // 推进到链接末尾
  }
  if (last < text.length) segments.push({ kind: 'text', value: text.slice(last) }); // 收尾普通文本
  return segments;
}

/** 长文本判定：字符数超过折叠阈值即需要折叠开关 */
export function isLongText(text: string): boolean {
  return text.length > COLLAPSE_THRESHOLD;
}

/** 消息预览文本：列表里显示的摘要 */
export function messagePreview(msg: ImMessage): string {
  if (msg.content_type === 'text') return msg.content; // 文本直接显示
  if (msg.content_type === 'image') return '[图片]'; // 图片消息预览
  if (msg.content_type === 'file') return `[文件] ${msg.object_name ?? ''}`; // 文件消息预览
  return msg.content; // system 等其它类型兜底
}

/** 发送状态图标：sent 单勾、delivered 双勾、read 双勾加粗由 CSS 区分 */
export function statusMark(status: ImMessage['status'], isZh: boolean): string {
  if (status === 'read') return isZh ? '已读' : 'Read'; // 对方已读
  if (status === 'delivered') return isZh ? '已送达' : 'Delivered'; // 已投递
  return isZh ? '已发送' : 'Sent'; // 仅落库
}
