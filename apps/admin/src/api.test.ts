/** 后台 API 客户端契约测试：凭证持久化、错误信封、401 通知与请求头注入。 */
import { afterEach, describe, expect, it, vi } from 'vitest'; // vitest 编排与断言
import { ApiError, describeError, loadCredential, onUnauthorized, request, saveCredential } from './api.js'; // 待测模块

/** 最小 localStorage 桩：只实现 api.ts 用到的三个方法 */
interface Store {
  getItem(key: string): string | null; // 读取
  setItem(key: string, value: string): void; // 写入
  removeItem(key: string): void; // 删除
} // Store 结束

/** 构造可注入的 localStorage 桩 */
function makeStore(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>(); // 内存表
  return { // 组装返回对象
    data, // 暴露给断言
    getItem: (key) => data.get(key) ?? null, // 读取内存表
    setItem: (key, value) => { data.set(key, value); }, // 写入内存表
    removeItem: (key) => { data.delete(key); }, // 删除内存键
  }; // 返回桩对象
} // makeStore 结束

/** 每个用例后清理全局桩，避免跨例污染 */
afterEach(() => {
  vi.unstubAllGlobals(); // 清除 fetch / window 桩
  vi.restoreAllMocks(); // 恢复间谍
}); // afterEach 结束

describe('describeError：统一错误文案', () => {
  it('ApiError 输出业务码 + 服务端文案', () => {
    const error = new ApiError(403, 'FORBIDDEN', '无权限', 'req-1', { permission: 'rbac:read' }); // 构造业务错误
    expect(describeError(error)).toBe('FORBIDDEN: 无权限'); // 码与文案拼接
    expect(error.status).toBe(403); // HTTP 状态保留
    expect(error.requestId).toBe('req-1'); // 请求链 ID 保留
    expect(error.details).toEqual({ permission: 'rbac:read' }); // 上下文原样透出
  }); // it 结束

  it('原生 Error 与字符串兜底', () => {
    expect(describeError(new Error('网络中断'))).toBe('网络中断'); // Error 取 message
    expect(describeError('boom')).toBe('boom'); // 其他值字符串化
  }); // it 结束
}); // describe 结束

describe('凭证持久化：loadCredential / saveCredential', () => {
  it('合法 token / bearer 凭证回读一致', () => {
    const store = makeStore(); // 内存存储
    vi.stubGlobal('window', { localStorage: store }); // 注入 window
    saveCredential({ kind: 'token', value: 'bootstrap-token' }); // 写 token 凭证
    expect(loadCredential()).toEqual({ kind: 'token', value: 'bootstrap-token' }); // 回读 token
    saveCredential({ kind: 'bearer', value: 'jwt-token' }); // 写 bearer 凭证
    expect(loadCredential()).toEqual({ kind: 'bearer', value: 'jwt-token' }); // 回读 bearer
    expect(store.data.has('mim.admin.credential.v1')).toBe(true); // 版本化键存在
  }); // it 结束

  it('脏数据、非法 kind 与空值按未登录处理', () => {
    const store = makeStore(); // 内存存储
    vi.stubGlobal('window', { localStorage: store }); // 注入 window
    store.data.set('mim.admin.credential.v1', 'not-json'); // 写非法 JSON
    expect(loadCredential()).toBeNull(); // 解析失败视作未登录
    store.data.set('mim.admin.credential.v1', JSON.stringify({ kind: 'other', value: 'x' })); // 非法 kind
    expect(loadCredential()).toBeNull(); // 拒绝未知凭证类型
    store.data.set('mim.admin.credential.v1', JSON.stringify({ kind: 'token', value: '' })); // 空值
    expect(loadCredential()).toBeNull(); // 空 value 拒绝
  }); // it 结束

  it('存储读写抛错时不阻断主流程', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => { throw new Error('denied'); } } }); // 读抛错
    expect(loadCredential()).toBeNull(); // 读异常回落未登录
    vi.stubGlobal('window', { localStorage: { removeItem: () => { throw new Error('denied'); } } }); // 写抛错
    expect(() => saveCredential(null)).not.toThrow(); // 清凭证不抛
  }); // it 结束
}); // describe 结束

describe('request：请求信封与全局 401 通知', () => {
  it('token 走 X-Admin-Token，bearer 走 Authorization', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '{"ok":true}' })); // 成功响应
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    await request('/admin/me', { credential: { kind: 'token', value: 't1' } }); // token 请求
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-Admin-Token': 't1' }); // 自定义头
    await request('/admin/me', { credential: { kind: 'bearer', value: 'b1' } }); // bearer 请求
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer b1' }); // 标准头
  }); // it 结束

  it('自定义头不得覆盖认证头；写请求补幂等键', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => '' })); // 空响应
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    await request('/admin/roles', { // 写请求
      method: 'POST', // POST 语义
      body: { code: 'x' }, // 请求体
      credential: { kind: 'bearer', value: 'b1' }, // 凭证
      headers: { Authorization: 'Bearer evil', 'X-Admin-Token': 'evil', 'x-region': 'cn' }, // 越权头
    }); // 请求结束
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>; // 取请求头
    expect(headers.Authorization).toBe('Bearer b1'); // 认证头未被顶掉
    expect(headers['X-Admin-Token']).toBeUndefined(); // 越权头未写入
    expect(headers['x-region']).toBe('cn'); // 普通自定义头保留
    expect(headers['idempotency-key']).toBeTruthy(); // 写请求补幂等键
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ code: 'x' })); // 请求体序列化
  }); // it 结束

  it('GET 不补幂等键，204 空体返回 undefined', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: true, status: 204, text: async () => '' })); // 204 响应
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    const result = await request<void>('/admin/me', { credential: null }); // 匿名 GET
    expect(result).toBeUndefined(); // 空体转 undefined
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>; // 取请求头
    expect(headers['idempotency-key']).toBeUndefined(); // GET 无需幂等键
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined(); // GET 无请求体
  }); // it 结束

  it('非 2xx 解析扁平错误信封并构造 ApiError', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ // 失败响应
      ok: false, // HTTP 失败
      status: 409, // 冲突
      text: async () => JSON.stringify({ code: 'CONFLICT', message: '已存在', request_id: 'r-2', details: { id: 'x' } }),
    })); // 响应桩结束
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    await expect(request('/admin/roles', { credential: null })).rejects.toMatchObject({ // 断言拒绝
      name: 'ApiError', // 错误类名
      status: 409, // 状态码
      code: 'CONFLICT', // 业务码
      message: '已存在', // 文案
      requestId: 'r-2', // 链 ID
      details: { id: 'x' }, // 上下文
    }); // 断言结束
  }); // it 结束

  it('401 通知所有订阅者，退订后不再通知', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => ({ ok: false, status: 401, text: async () => '{"code":"AUTH_UNAUTHORIZED","message":"未登录"}' })); // 401
    vi.stubGlobal('fetch', fetchMock); // 注入 fetch
    const first = vi.fn(); // 订阅者一
    const second = vi.fn(); // 订阅者二
    const offFirst = onUnauthorized(first); // 登记订阅一
    const offSecond = onUnauthorized(second); // 登记订阅二
    await expect(request('/admin/me', { credential: null })).rejects.toBeInstanceOf(ApiError); // 仍抛出原始错误
    expect(first).toHaveBeenCalledTimes(1); // 订阅一通知一次
    expect(second).toHaveBeenCalledTimes(1); // 订阅二通知一次
    offFirst(); // 退订一
    offSecond(); // 退订二
    await expect(request('/admin/me', { credential: null })).rejects.toBeInstanceOf(ApiError); // 再次请求
    expect(first).toHaveBeenCalledTimes(1); // 退订后不再增加
    expect(second).toHaveBeenCalledTimes(1); // 退订后不再增加
  }); // it 结束
}); // describe 结束
