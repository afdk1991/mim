/** 举报处置与申诉审批挂起开关（2026-12-01 用户指令）：全站仅保留只读队列与用户侧提交。 */

/** 审批写动作统一挂起：后端端点保留供契约测试与未来复用，但前端不渲染受理 / 驳回 / 隐藏 / 删除入口。 */
export const MODERATION_APPROVAL_SUSPENDED = true; // 单一真源：改为 false 才恢复审批 UI

/** 挂起说明：队列与提交仍可用，处置动作暂不接线。 */
export const APPROVAL_SUSPENDED_NOTICE = '举报处置与申诉审批已挂起：当前仅支持提交与只读查看，暂不提供受理 / 驳回 / 隐藏 / 删除操作。'; // 文案统一

/** 判断审批写动作是否禁用（纯函数便于测试与后续开关接线）。 */
export function approvalActionsDisabled(): boolean {
  return MODERATION_APPROVAL_SUSPENDED; // 直接回读单一真源
} // approvalActionsDisabled 结束

/** 审批写调用前置闸门：挂起时直接抛错，避免前端绕过 UI 误调旧端点。 */
export function ensureApprovalEnabled(): void {
  if (MODERATION_APPROVAL_SUSPENDED) throw new Error(APPROVAL_SUSPENDED_NOTICE); // 挂起期禁止写调用
} // ensureApprovalEnabled 结束
