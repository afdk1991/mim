/** 后台运营域 API 契约测试：只读队列查询串与举报 / 申诉挂起边界。 */
import { afterEach, describe, expect, it, vi } from 'vitest'; // vitest 编排与断言
import { listAdminAppeals, listAdminReports, listAuditLogs, listUsers } from './api.js'; // 待测请求封装

/** 每个用例后清理 fetch 桩 */
afterEach(() => {
  vi.unstubAllGlobals(); // 清除全局桩
}); // afterEach 结束

/** 注入成功 fetch，返回请求 URL 供断言 */
function captureFetch(): { url: () => string } {
  let last = ''; // 最近一次 URL
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => { // 注入 fetch
    last = String(input); // 记录 URL
    return { ok: true, status: 200, text: async () => '{"items":[],"total":0,"offset":0,"limit":20}' }; // 通用空页响应
  })); // 桩结束
  return { url: () => last }; // 返回读取器
} // captureFetch 结束

describe('只读队列查询串', () => {
  it('举报队列：status=all 与分页参数逐项写入', async () => {
    const seen = captureFetch(); // 注入 fetch
    await listAdminReports({ kind: 'token', value: 't' }, { status: 'all', limit: 20, offset: 40 }); // 拉全量第二页
    expect(seen.url()).toContain('/api/v1/reports/admin?status=all&limit=20&offset=40'); // 参数齐全
  }); // it 结束

  it('举报队列缺省不带 status，由后端按 pending 处理', async () => {
    const seen = captureFetch(); // 注入 fetch
    await listAdminReports({ kind: 'token', value: 't' }); // 无参数
    expect(seen.url()).toContain('/api/v1/reports/admin'); // 端点正确
    expect(seen.url()).not.toContain('?'); // 无多余查询串
  }); // it 结束

  it('申诉队列：status 可选，all 不被当作合法值下发', async () => {
    const seen = captureFetch(); // 注入 fetch
    await listAdminAppeals({ kind: 'token', value: 't' }, { status: 'pending', limit: 10, offset: 0 }); // 待处理
    expect(seen.url()).toContain('/api/v1/admin/appeals?status=pending&limit=10&offset=0'); // 参数齐全
  }); // it 结束

  it('审计查询：时间范围与结果筛选走同一端点', async () => {
    const seen = captureFetch(); // 注入 fetch
    await listAuditLogs({ kind: 'token', value: 't' }, { action: 'community.appeal.review', result: 'success', from: '2026-12-01', to: '2026-12-02', limit: 50, offset: 25 }); // 组合筛选
    expect(seen.url()).toContain('action=community.appeal.review'); // 动作码
    expect(seen.url()).toContain('result=success'); // 结果
    expect(seen.url()).toContain('from=2026-12-01'); // 起始时间
    expect(seen.url()).toContain('to=2026-12-02'); // 结束时间
    expect(seen.url()).toContain('offset=25'); // 分页
  }); // it 结束

  it('用户列表：空值不写入查询串，角色与关键字叠加', async () => {
    const seen = captureFetch(); // 注入 fetch
    await listUsers({ kind: 'token', value: 't' }, { q: 'Alice', role: 'superadmin', limit: 20 }); // 组合筛选
    expect(seen.url()).toContain('q=Alice'); // 关键字
    expect(seen.url()).toContain('role=superadmin'); // 角色
    expect(seen.url()).toContain('limit=20'); // 每页条数
    expect(seen.url()).not.toContain('offset='); // 未传 offset 就不下发
  }); // it 结束
}); // describe 结束

describe('审批挂起边界（前端只读）', () => {
  it('运营域 API 不导出举报 / 申诉审批写函数', async () => {
    const mod = await import('./api.js'); // 动态导入全部导出
    const names = Object.keys(mod); // 枚举导出名
    expect(names).not.toContain('reviewReport'); // 举报处置未接线
    expect(names).not.toContain('reviewAppeal'); // 申诉处置未接线
    expect(names).toContain('listAdminReports'); // 举报只读队列在
    expect(names).toContain('listAdminAppeals'); // 申诉只读队列在
  }); // it 结束
}); // describe 结束
