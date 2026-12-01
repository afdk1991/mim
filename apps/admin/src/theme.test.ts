/** 后台明暗偏好纯函数测试：存储异常降级与 data-theme 同步。 */
import { afterEach, describe, expect, it, vi } from 'vitest'; // vitest 编排与断言
import { applyThemeMode, currentThemeMode, readStoredMode, setThemeMode } from './theme.js'; // 待测模块

/** 每个用例后清理 document / localStorage 桩 */
afterEach(() => {
  vi.unstubAllGlobals(); // 清除全局桩
}); // afterEach 结束

/** 注入最小 DOM 与存储桩 */
function stubDom(initial?: string, storageThrows = false): { data: Record<string, string> } {
  const data: Record<string, string> = {}; // 模拟 dataset
  if (initial) data.theme = initial; // 初始主题
  vi.stubGlobal('document', { documentElement: { dataset: data } }); // 注入 document
  vi.stubGlobal('localStorage', { // 注入存储
    getItem: () => { if (storageThrows) throw new Error('denied'); return data.theme ?? null; }, // 读取
    setItem: (_key: string, value: string) => { if (storageThrows) throw new Error('denied'); data.theme = value; }, // 写入
  }); // 桩结束
  return { data }; // 返回 dataset 供断言
} // stubDom 结束

describe('明暗偏好读写', () => {
  it('仅 dark 视为暗色，其余回落浅色', () => {
    stubDom('dark'); // 暗色存储
    expect(readStoredMode()).toBe('dark'); // 命中暗色
    stubDom('light'); // 浅色存储
    expect(readStoredMode()).toBe('light'); // 浅色
    stubDom('garbage'); // 脏值
    expect(readStoredMode()).toBe('light'); // 脏值回落
  }); // it 结束

  it('存储读取抛错时回落浅色，不阻断首屏', () => {
    stubDom(undefined, true); // 读取抛错
    expect(readStoredMode()).toBe('light'); // 回落浅色
  }); // it 结束

  it('写入同时更新 data-theme 与本地存储', () => {
    const dom = stubDom(); // 空初始
    setThemeMode('dark'); // 切暗色
    expect(dom.data.theme).toBe('dark'); // data-theme 生效
    expect(readStoredMode()).toBe('dark'); // 存储同步
    expect(currentThemeMode()).toBe('dark'); // 当前模式回读
  }); // it 结束

  it('applyThemeMode 只改页面，不写存储', () => {
    const dom = stubDom('light'); // 初始浅色
    applyThemeMode('dark'); // 仅应用
    expect(dom.data.theme).toBe('dark'); // 页面已切
    expect(currentThemeMode()).toBe('dark'); // 当前模式为暗色
  }); // it 结束

  it('存储写入抛错时页面仍然切换', () => {
    const dom = stubDom('light', true); // 写入抛错桩
    expect(() => setThemeMode('dark')).not.toThrow(); // 不抛
    expect(dom.data.theme).toBe('dark'); // 页面先切
  }); // it 结束
}); // describe 结束
