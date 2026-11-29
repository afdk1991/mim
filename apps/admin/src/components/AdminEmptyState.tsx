/**
 * 后台共享空态组件（2026-11-29）：把各视图自写的纯文字空态换成
 * 「占位插图 + 标题 + 说明 + 操作槽」结构，与前台 web EmptyState 同构。
 *
 * 纯展示组件：不接接口、不自带行为；操作槽（重试 / 新建等按钮）由调用方传入，
 * 保证跳转与刷新口径与所在视图一致。
 */

// 仅类型导入：操作槽允许传任意按钮 / 链接节点
import type { ReactNode } from 'react';

/** 空态类目：覆盖无数据 / 无搜索结果 / 无权限 / 加载失败 / 兜底五类场景 */
export type AdminEmptyKind =
  | 'data' // 列表确实没有记录
  | 'search' // 筛选或关键词无匹配
  | 'forbidden' // 无权限查看该区块
  | 'failed' // 加载失败（配合操作槽重试）
  | 'default'; // 兜底空态

/** 空态组件入参：标题必填，类目 / 说明 / 操作按钮可选 */
interface AdminEmptyStateProps {
  kind?: AdminEmptyKind; // 场景类目，缺省走兜底
  title: string; // 空态标题：一句话说明当前状态
  hint?: string; // 补充说明：引导下一步动作
  action?: ReactNode; // 操作槽位：重试 / 新建等按钮，由调用方决定形态
}

/** 类目 → 装饰占位图形：纯 CSS 圆形底 + 内框，不依赖外部图片素材 */
const KIND_GLYPH: Record<AdminEmptyKind, string> = {
  data: 'data', // 无数据：清单占位
  search: 'search', // 搜索无结果：放大镜占位
  forbidden: 'forbidden', // 无权限：锁形占位
  failed: 'failed', // 加载失败：警示占位
  default: 'default', // 兜底占位
};

/**
 * 空态渲染：复用 `.admin-empty` 表面与留白；不自带按钮行为。
 * 插图为装饰性，屏幕阅读器不朗读，标题已承载状态语义。
 */
export function AdminEmptyState({ kind = 'default', title, hint, action }: AdminEmptyStateProps) {
  return (
    <div className="admin-empty" data-kind={KIND_GLYPH[kind]}>
      <span className="admin-empty-icon" aria-hidden="true" />{/* 装饰占位图形，不播报 */}
      <strong className="admin-empty-title">{title}</strong>{/* 空态标题：主文字层级 */}
      {hint ? <span className="admin-empty-hint">{hint}</span> : null}{/* 补充说明：可选，缺省不渲染节点 */}
      {action ? <div className="admin-empty-action">{action}</div> : null}{/* 操作槽位：可选 */}
    </div>
  );
} // AdminEmptyState 结束
