/** 举报 / 申诉审批挂起开关测试：只读队列保留，审批写动作不开放。 */

import { describe, expect, it, vi } from 'vitest'; // vitest 编排
import { APPROVAL_SUSPENDED_NOTICE, MODERATION_APPROVAL_SUSPENDED, approvalActionsDisabled, ensureApprovalEnabled } from './moderation-approval.js'; // 待测常量与函数
import { reviewAppeal } from '../api/appeals.js'; // 申诉审批写封装
import { resolveReport } from '../api/community.js'; // 举报处置写封装

describe('审批挂起单一真源', () => {
  it('开关默认挂起，纯函数与常量一致', () => {
    expect(MODERATION_APPROVAL_SUSPENDED).toBe(true); // 当前轮次挂起审批
    expect(approvalActionsDisabled()).toBe(true); // 纯函数回读一致
  }); // it 结束

  it('挂起文案明确说明只读与暂不开放的写动作', () => {
    expect(APPROVAL_SUSPENDED_NOTICE).toContain('只读'); // 只读口径
    expect(APPROVAL_SUSPENDED_NOTICE).toContain('提交'); // 用户侧提交仍可用
    expect(APPROVAL_SUSPENDED_NOTICE).toContain('受理'); // 审批动作明确关闭
    expect(APPROVAL_SUSPENDED_NOTICE).toContain('驳回'); // 驳回同样关闭
  }); // it 结束

  it('ensureApprovalEnabled 在挂起期抛错', () => {
    expect(() => ensureApprovalEnabled()).toThrow(APPROVAL_SUSPENDED_NOTICE); // 闸门抛挂起文案
  }); // it 结束
}); // describe 结束

describe('审批写封装在挂起期不发请求', () => {
  it('reviewAppeal 直接拒绝', () => {
    const fetchMock = vi.fn(); // 拦截请求
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    expect(() => reviewAppeal('a1', 'accept', '')).toThrow(APPROVAL_SUSPENDED_NOTICE); // 同步抛错
    expect(fetchMock).not.toHaveBeenCalled(); // 未发写请求
    vi.unstubAllGlobals(); // 清理
  }); // it 结束

  it('resolveReport 直接拒绝', () => {
    const fetchMock = vi.fn(); // 拦截请求
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    expect(() => resolveReport('r1', 'dismiss')).toThrow(APPROVAL_SUSPENDED_NOTICE); // 同步抛错
    expect(fetchMock).not.toHaveBeenCalled(); // 未发写请求
    vi.unstubAllGlobals(); // 清理
  }); // it 结束
}); // describe 结束
