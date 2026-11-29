/**
 * 聊天消息气泡（2026-11-25 由 Chat.tsx 拆分）：图片气泡 / 文件气泡。
 * 两者都按 object_key 申请下载签名，失败回退文字占位，不阻塞消息列表渲染。
 */

// React 钩子：本地签名地址与失败态
import { useEffect, useState } from 'react';
// API 客户端：下载签名
import { api } from '../../api';
// 公开地址归一化：签名下载链接在跨源构建下补 API 源
import { resolvePublicUrl } from '../../api/request.js';
// 文件体积格式化复用纯函数模块
import { COLLAPSE_THRESHOLD, formatBytes, isLongText, splitTextSegments } from './format.js';

/** 图片气泡：按 object_key 向服务端申请下载签名，取到后内联渲染缩略图，点击可看原图
 *  - 签名地址有时效，故按 object_key 缓存一次结果，消息列表重渲染不重复申请
 *  - 申请失败时回退为文字占位，不阻塞消息展示
 * 入口：消息 content_type === 'image' 且带 object_key
 * 出口：<img> 或占位文本
 */
export function ChatImageBubble({ objectKey, name, isZh }: { objectKey: string; name?: string; isZh: boolean }) {
  const [url, setUrl] = useState<string | null>(null); // 签名后的可访问地址
  const [failed, setFailed] = useState(false); // 申请失败标记
  useEffect(() => {
    let alive = true; // 组件卸载后丢弃回调，避免卸载后 setState
    setFailed(false); // 每次换 key 重置失败态
    api.media
      .presignDownload(objectKey, 3600) // 申请 1 小时有效的下载签名
      .then((res) => {
        if (alive) setUrl(resolvePublicUrl(res.download.url)); // 拿到直链并归一化（相对签名链接补 API 源）
      }) // 代码块结束
      .catch(() => {
        if (alive) setFailed(true); // 失败回退占位
      });
    return () => { // 返回当前函数的处理结果
      alive = false; // 清理标记
    }; // 代码块结束
  }, [objectKey]); // 仅 object_key 变化时重新申请
  if (failed) return <span className="chat-image-fallback">{`[图片] ${name ?? ''}`}</span>; // 失败占位
  if (!url) return <span className="chat-image-loading">{isZh ? '图片加载中…' : 'Loading…'}</span>; // 加载中占位
  return ( // 返回当前函数的处理结果
    <a className="chat-image" href={url} target="_blank" rel="noopener noreferrer" title={name ?? ''}>{/* 执行当前业务步骤 */}
      <img src={url} alt={name ?? (isZh ? '图片' : 'image')} loading="lazy" />{/* 缩略展示，点击开原图 */}
    </a>
  ); // 执行当前业务步骤
}

/** 文件气泡：按 object_key 申请下载签名，给出文件名、体积与下载按钮
 *  - 点击下载即触发浏览器保存（download 属性带原始文件名）
 *  - 申请失败时回退为纯文本占位，不影响其它消息渲染
 */
export function ChatFileBubble({ objectKey, name, size, isZh }: { objectKey: string; name?: string; size?: number | null; isZh: boolean }) {
  const [url, setUrl] = useState<string | null>(null); // 签名后的下载地址
  const [failed, setFailed] = useState(false); // 申请失败标记
  useEffect(() => {
    let alive = true; // 卸载后丢弃回调
    setFailed(false); // 切换文件时重置失败态
    api.media
      .presignDownload(objectKey, 3600) // 申请 1 小时有效下载签名
      .then((res) => {
        if (alive) setUrl(resolvePublicUrl(res.download.url)); // 拿到直链并归一化（相对签名链接补 API 源）
      }) // 代码块结束
      .catch(() => {
        if (alive) setFailed(true); // 失败回退
      });
    return () => { // 返回当前函数的处理结果
      alive = false; // 清理标记
    }; // 代码块结束
  }, [objectKey]); // 仅对象键变化时重新申请
  const label = name ?? (isZh ? '文件' : 'file'); // 展示文件名
  if (failed) return <span className="chat-file-fallback">{`[文件] ${label}`}</span>; // 失败占位
  return ( // 返回当前函数的处理结果
    <span className="chat-file">{/* 执行当前业务步骤 */}
      <span className="chat-file-name">{label}</span>{/* 文件名 */}
      {size ? <span className="chat-file-size">{formatBytes(size)}</span> : null}{/* 体积 */}
      {url ? (
        <a className="btn ghost small chat-file-download" href={url} download={label} target="_blank" rel="noopener noreferrer">{/* 执行当前业务步骤 */}
          {isZh ? '下载' : 'Download'}
        </a>
      ) : (
        <span className="muted">{isZh ? '准备中…' : 'Preparing…'}</span>
      )}{/* 下载入口 */}
    </span>
  ); // 执行当前业务步骤
}

/** 文本气泡：行内安全外链可点击、长文本折叠、一键复制消息
 *  - 链接仅放行 http/https（伪协议在 splitTextSegments 内拦截），新标签打开并带 noopener
 *  - 超过折叠阈值默认收起首段，「展开 / 收起」本地切换，不改变消息内容
 *  - 复制走剪贴板 API；非安全上下文 / 权限拒绝时静默降级为手动选中复制，不弹错误
 */
export function ChatTextBubble({ text, isZh }: { text: string; isZh: boolean }) {
  const [expanded, setExpanded] = useState(false); // 长文本展开状态：默认收起
  const [copied, setCopied] = useState(false); // 复制成功短暂反馈标记
  const long = isLongText(text); // 是否达到折叠阈值
  // 收起态截取首段并补省略号；展开态保留全文，链接分段按展示文本解析
  const shown = long && !expanded ? `${text.slice(0, COLLAPSE_THRESHOLD)}…` : text;
  const segments = splitTextSegments(shown); // 切出普通文本 / 外链片段

  async function copyMessage() { // 复制全文到剪贴板
    try {
      await navigator.clipboard.writeText(text); // 写入原始全文（非收起截断版）
      setCopied(true); // 进入「已复制」反馈
      window.setTimeout(() => setCopied(false), 1600); // 1.6 秒后复位反馈
    } catch {
      /* 剪贴板不可用：保留文本可手动选中复制，不抛错 */
    }
  }

  return (
    <span className="chat-text-bubble">
      <span className="chat-msg-text">
        {segments.map((seg, index) =>
          seg.kind === 'link' && seg.url ? (
            <a key={index} href={seg.url} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
              {seg.value}
            </a>
          ) : (
            <span key={index}>{seg.value}</span>
          ),
        )}
      </span>
      <span className="chat-bubble-actions">
        {long ? (
          <button type="button" className="chat-bubble-toggle" onClick={(event) => { event.stopPropagation(); setExpanded((v) => !v); }}>
            {expanded ? (isZh ? '收起' : 'Less') : (isZh ? '展开' : 'More')}
          </button>
        ) : null}
        <button
          type="button"
          className="chat-bubble-copy"
          aria-label={isZh ? '复制消息' : 'Copy message'}
          onClick={(event) => { event.stopPropagation(); void copyMessage(); }}
        >
          {copied ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制' : 'Copy')}
        </button>
      </span>
    </span>
  );
}
