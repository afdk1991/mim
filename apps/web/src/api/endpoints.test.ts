/**
 * 业务端点封装契约测试（第三轮收口 · 前台 Web 接线）。
 *
 * 不启动浏览器、不打真实网络：stub 全局 fetch，断言：
 *   - 三个详情直取方法按 id 拼路径并返回后端信封（announcement / entry / item）；
 *   - 列表方法把 limit / offset / kind / container_id / status / source / q 拼成查询串，
 *     回读后端真实分页包装 { items, total, offset, limit }；
 *   - 404 / 5xx 统一抛 ApiError，状态码与业务 code 原样保留，供视图分流缺失 / 失败空态。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'; // 测试编排与 mock
import { api } from './endpoints.js'; // 待测端点集合
import { ApiError, BASE } from './request.js'; // 统一错误类型与路径前缀

/** 最近一次 fetch 捕获的请求路径列表。 */
interface StubResult {
  calls: string[]; // 已发起的完整 URL
  fn: ReturnType<typeof vi.fn>; // 原始 mock 函数，便于断言调用次数
} // StubResult 结构结束

/** stub 全局 fetch：按给定状态码与 JSON 体回伪 Response，记录请求 URL。 */
function stubFetch(status: number, body: unknown): StubResult {
  const calls: string[] = []; // 捕获的完整 URL
  const fn = vi.fn(async (input: string | URL) => { // 伪 fetch：只解析文本再 JSON 序列化
    calls.push(String(input)); // 记录完整地址
    return { // 伪 Response：形状对齐真实 fetch 返回值
      ok: status >= 200 && status < 300, // 与 Response.ok 同口径
      status, // 保留 HTTP 状态码
      text: async () => JSON.stringify(body), // request 出口先读文本再解析 JSON
    } as Response; // 伪 Response 类型断言结束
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

describe('详情直取：按 id 拼路径并返回后端信封', () => { // 详情直取分组开始
  it('公告详情 GET /announcements/:id，回读 announcement 投影', async () => { // 用例：公告详情
    const body = { announcement: { id: 'ann-1', title: '版本发布', body: '公告正文', pinned: true, published_at: '2026-11-30T00:00:00Z' } }; // 后端公告信封样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.content.announcement('ann-1'); // 调用待测公告详情方法

    expect(calls[0]).toBe(`${BASE}/announcements/ann-1`); // 路径段直取，不再拉全量清单
    expect(res.announcement.id).toBe('ann-1'); // 信封字段原样回读
    expect(res.announcement.title).toBe('版本发布'); // 标题字段保持不变形
  }); // 用例结束

  it('更新日志详情 GET /changelog/:id，回读 entry 投影', async () => { // 用例：日志详情
    const body = { entry: { id: 'cl-1', version: '0.0.1', title: '首轮上线', body: '日志正文', published_at: '2026-11-30T00:00:00Z', changes: ['新增登录', '修复问题'] } }; // 后端日志信封样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.content.changelogEntry('cl-1'); // 调用待测日志详情方法

    expect(calls[0]).toBe(`${BASE}/changelog/cl-1`); // 静态段 versions 由后端先注册，前端直取 :id
    expect(res.entry.version).toBe('0.0.1'); // 版本号字段原样回读
    expect(res.entry.changes).toEqual(['新增登录', '修复问题']); // 变更条目数组原样回读
  }); // 用例结束

  it('统一内容快照详情 GET /content/items/:id，回读 item 投影', async () => { // 用例：快照详情
    const body = { item: { id: 'ci-1', source: 'community_thread', source_id: 't1', container_kind: 'board', container_id: 'b1', author_id: null, kind: 'text', title: '动态', summary: '摘要', body: '正文', status: 'published', metrics: { views: 12 }, created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' } }; // 后端快照信封样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.content.feedItem('ci-1'); // 调用待测快照详情方法

    expect(calls[0]).toBe(`${BASE}/content/items/ci-1`); // 快照详情直取
    expect(res.item.source).toBe('community_thread'); // 来源字段原样回读
    expect(res.item.metrics).toEqual({ views: 12 }); // 指标字段原样回读
  }); // 用例结束

  it('id 含特殊字符时经 encodeURIComponent 编码进路径', async () => { // 用例：特殊字符编码
    stubFetch(200, { announcement: { id: 'a b/c', title: 't', body: 'b', pinned: false, published_at: null } }); // stub 成功响应

    await api.content.announcement('a b/c'); // 传入带空格与斜杠的 id

    const url = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string; // 取出本次请求完整 URL
    expect(url).toBe(`${BASE}/announcements/${encodeURIComponent('a b/c')}`); // 空格 / 斜杠被编码，不破坏路径
  }); // 用例结束
}); // 详情直取分组结束

describe('列表分页与筛选参数：回读真实 total / offset / limit', () => { // 分页筛选分组开始
  it('公告列表补 limit / offset，分页包装原样回读', async () => { // 用例：公告分页
    const body = { items: [{ id: 'a1' }], total: 7, offset: 40, limit: 20 }; // 后端分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.content.announcements({ limit: 20, offset: 40 }); // 带分页参数调用公告列表

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('limit')).toBe('20'); // 页长透传
    expect(qs.get('offset')).toBe('40'); // 偏移量透传
    expect(res.total).toBe(7); // 真实 COUNT，不再用 items.length 假计数
    expect(res.offset).toBe(40); // 回读偏移量
    expect(res.limit).toBe(20); // 回读页长
  }); // 用例结束

  it('更新日志列表只传 offset 时不带 limit（后端默认兜底）', async () => { // 用例：仅偏移量
    const body = { items: [{ id: 'c1' }], total: 3, offset: 30, limit: 20 }; // 后端分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    await api.content.changelog({ offset: 30 }); // 只传偏移量调用日志列表

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('offset')).toBe('30'); // 偏移量透传
    expect(qs.has('limit')).toBe(false); // 未传 limit 不拼空值
  }); // 用例结束

  it('内容流叠加 kind / container_id 筛选与分页参数', async () => { // 用例：内容流筛选分页
    const body = { items: [{ id: 'f1' }], total: 9, offset: 10, limit: 50 }; // 后端分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.content.feed({ kind: 'video', container_id: 'board-1', limit: 50, offset: 10 }); // 筛选 + 分页一并传入

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('kind')).toBe('video'); // 内容类型筛选透传
    expect(qs.get('container_id')).toBe('board-1'); // 容器筛选透传
    expect(qs.get('limit')).toBe('50'); // 页长透传
    expect(qs.get('offset')).toBe('10'); // 偏移量透传
    expect(res.total).toBe(9); // 真实总数回读
  }); // 用例结束

  it('我的商城订单按 status 过滤并带分页参数', async () => { // 用例：订单状态分页
    const body = { items: [{ id: 'o1' }], total: 4, offset: 20, limit: 50 }; // 后端分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    const res = await api.shop.orders({ status: 'paid', limit: 50, offset: 20 }); // 状态筛选 + 分页传入

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('status')).toBe('paid'); // 订单状态筛选透传
    expect(qs.get('limit')).toBe('50'); // 页长透传
    expect(qs.get('offset')).toBe('20'); // 偏移量透传
    expect(res.total).toBe(4); // 真实总数回读
  }); // 用例结束

  it('我的售后按 status 过滤，无分页参数时查询串为空', async () => { // 用例：售后状态筛选
    const body = { items: [{ id: 's1' }], total: 2, offset: 0, limit: 50 }; // 后端分页包装样例
    const { calls } = stubFetch(200, body); // stub fetch 并捕获请求地址

    await api.shop.myAfterSales({ status: 'approved' }); // 只传售后状态调用

    const qs = paramsOf(calls[0]); // 解析本次查询参数
    expect(qs.get('status')).toBe('approved'); // 售后状态筛选透传
    expect(qs.has('limit')).toBe(false); // 未传页长不拼空值
    expect(qs.has('offset')).toBe(false); // 未传偏移不拼空值
  }); // 用例结束

  it('统一订单支持 source=community 产线过滤与分页；无参调用不带查询串', async () => { // 用例：统一订单产线分页
    const body = { items: [{ id: 'u1' }], total: 5, offset: 10, limit: 20 }; // 后端分页包装样例
    const first = stubFetch(200, body); // 第一次 stub：带参调用

    const res = await api.commerce.orders({ source: 'community', limit: 20, offset: 10 }); // 产线筛选 + 分页传入

    const qs = paramsOf(first.calls[0]); // 解析第一次查询参数
    expect(qs.get('source')).toBe('community'); // 后端 parseSource 允许 community 产线
    expect(qs.get('limit')).toBe('20'); // 页长透传
    expect(qs.get('offset')).toBe('10'); // 偏移量透传
    expect(res.total).toBe(5); // 真实总数回读

    vi.unstubAllGlobals(); // 复位后再测无参调用
    const second = stubFetch(200, { items: [], total: 0, offset: 0, limit: 50 }); // 第二次 stub：空清单
    await api.commerce.orders(); // 无参调用保持向后兼容

    expect(second.calls[0]).toBe(`${BASE}/commerce/orders`); // 无参不留问号
  }); // 用例结束
}); // 分页筛选分组结束

describe('错误口径：404 与 5xx 统一抛 ApiError 并保留状态码', () => { // 错误分流分组开始
  it('详情 404 NOT_FOUND 抛 ApiError(status=404)，供视图判缺失空态', async () => { // 用例：404 错误
    stubFetch(404, { code: 'NOT_FOUND', message: '条目不存在' }); // stub 404 业务错误信封

    await expect(api.content.announcement('missing')).rejects.toMatchObject({ // 断言拒绝值形状
      name: 'ApiError', // 统一错误类型名
      code: 'NOT_FOUND', // 业务错误码原样保留
      status: 404, // HTTP 状态码原样保留
    } satisfies Partial<ApiError>); // 类型收窄断言结束
  }); // 用例结束

  it('5xx 抛 ApiError(status=500)，与 404 分流到可重试失败空态', async () => { // 用例：5xx 错误
    stubFetch(500, { code: 'INTERNAL_ERROR', message: '服务暂时不可用' }); // stub 5xx 错误信封

    await expect(api.content.feedItem('ci-x')).rejects.toMatchObject({ // 断言拒绝值形状
      name: 'ApiError', // 统一错误类型名
      code: 'INTERNAL_ERROR', // 业务错误码原样保留
      status: 500, // HTTP 状态码原样保留
    } satisfies Partial<ApiError>); // 类型收窄断言结束
  }); // 用例结束
}); // 错误分流分组结束
