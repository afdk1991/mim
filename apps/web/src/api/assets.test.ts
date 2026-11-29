/**
 * 付费资产端点封装契约测试（第三轮收口 · 前台 Web 接线）。
 *
 * stub 全局 fetch，断言：
 *   - 资产列表 kind / q / limit / offset 拼成查询串，回读 total / offset / limit 与既有 vip_level；
 *   - 空筛选不拼空值；我的资产带 limit / offset 并回读本人购买 total。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'; // 测试编排与 mock
import { BASE } from './request.js'; // 路径前缀
import { fetchAssets, fetchMyAssets } from './assets.js'; // 待测资产端点

/** stub 全局 fetch：记录 URL 并回伪 Response。 */
function stubFetch(status: number, body: unknown) {
  const calls: string[] = []; // 捕获的完整 URL
  const fn = vi.fn(async (input: string | URL) => { // 伪 fetch：记录地址并回文本响应
    calls.push(String(input)); // 记录完整地址
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response; // 伪 Response 形状
  }); // 伪 fetch 回调结束
  vi.stubGlobal('fetch', fn); // 替换全局 fetch
  return { calls, fn }; // 暴露捕获列表与原始 mock
} // stubFetch 结束

/** 从完整 URL 取查询参数。 */
function paramsOf(url: string): URLSearchParams {
  return new URL(url, 'http://localhost').searchParams; // 基址仅用于解析相对路径
} // paramsOf 结束

afterEach(() => { // 每个用例后复位全局 stub
  vi.unstubAllGlobals(); // 卸载 fetch stub，避免污染其他用例
}); // afterEach 结束

describe('资产列表 /assets', () => { // 资产列表分组开始
  it('kind / q / limit / offset 拼成查询串，分页包装与 vip_level 原样回读', async () => { // 用例：列表筛选分页
    const body = { items: [{ code: 'a1' }], total: 6, offset: 20, limit: 60, vip_level: 2 }; // 后端资产分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await fetchAssets({ kind: 'gallery', q: '猫', limit: 60, offset: 20 }); // 筛选 + 分页一并传入

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('kind')).toBe('gallery'); // 资产类型筛选透传
    expect(qs.get('q')).toBe('猫'); // 关键词搜索透传
    expect(qs.get('limit')).toBe('60'); // 页长透传
    expect(qs.get('offset')).toBe('20'); // 偏移量透传
    expect(res.total).toBe(6); // published 口径真实 COUNT
    expect(res.offset).toBe(20); // 回读偏移量
    expect(res.limit).toBe(60); // 回读页长
    expect(res.vip_level).toBe(2); // 既有 VIP 字段保留
  }); // 用例结束

  it('空筛选不拼 kind / q 空值；未传分页参数时后端默认兜底', async () => { // 用例：空筛选
    stubFetch(200, { items: [], total: 0, offset: 0, limit: 60, vip_level: 0 }); // stub 空清单响应

    await fetchAssets({}); // 空筛选对象调用

    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string; // 取出本次请求完整 URL
    expect(url).toBe(`${BASE}/assets`); // 无参数不留问号，空值不参与查询串
  }); // 用例结束
}); // 资产列表分组结束

describe('我的资产 /assets/mine/list', () => { // 我的资产分组开始
  it('limit / offset 拼成查询串，total 为本人购买真实条数', async () => { // 用例：我的资产分页
    const body = { items: [{ code: 'a1' }], total: 3, offset: 10, limit: 50 }; // 后端我的资产分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await fetchMyAssets({ limit: 50, offset: 10 }); // 分页参数传入

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('limit')).toBe('50'); // 页长透传
    expect(qs.get('offset')).toBe('10'); // 偏移量透传
    expect(res.total).toBe(3); // 真实购买条数回读
    expect(res.items).toHaveLength(1); // 清单条数回读
  }); // 用例结束

  it('无参调用保持向后兼容，不带查询串', async () => { // 用例：无参兼容
    stubFetch(200, { items: [], total: 0, offset: 0, limit: 50 }); // stub 空清单响应

    await fetchMyAssets(); // 无参调用

    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string; // 取出本次请求完整 URL
    expect(url).toBe(`${BASE}/assets/mine/list`); // 既有无参调用方不受影响
  }); // 用例结束
}); // 我的资产分组结束
