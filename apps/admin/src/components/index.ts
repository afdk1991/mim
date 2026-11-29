/**
 * 后台共享展示组件统一出口（2026-11-29）：
 * 空态 / 错误条 / 骨架 / 字段级错误，均为纯展示组件，不接新接口。
 */

export { AdminEmptyState } from './AdminEmptyState'; // 共享空态：类目 + 标题 + 说明 + 操作槽
export type { AdminEmptyKind } from './AdminEmptyState'; // 空态类目类型
export { AdminErrorBar } from './AdminErrorBar'; // 共享错误条：文案 + 可选重试
export { AdminSkeleton } from './AdminSkeleton'; // 共享骨架：卡片 / 行 / 详情三态
export type { AdminSkeletonVariant } from './AdminSkeleton'; // 骨架形态类型
export { AdminFieldError } from './AdminFieldError'; // 字段级就地红字
export { AdminConfirmDialog } from './AdminConfirmDialog'; // 共享确认弹窗：替代原生 confirm
