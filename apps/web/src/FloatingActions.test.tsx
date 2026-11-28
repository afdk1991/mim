// @vitest-environment jsdom
/**
 * FloatingActions 组件级测试：悬浮 rail 双向快拉键的边界显隐与定位口径。
 *
 * 在 jsdom 内渲染真实 React 组件，不打真实网络；覆盖：
 *   - 顶部 / 中部 / 底部三态下 ↑ ↓ 两个方向按钮的显隐；
 *   - 「拉到底部/最新」开关关闭时 ↓ 不渲染；悬浮总开关关闭时整组不渲染；
 *   - 点击 ↓ 优先定位内部最新消息锚点，无锚点时回退窗口平滑滚到底；
 *   - 双向按钮带中英 aria-label / title 与 ≥44px 热区。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'; // 测试编排与 mock
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'; // React 组件渲染与交互
import { FloatingActions } from './FloatingActions.js'; // 待测组件
import { DEFAULT_SITE_OPTIONS, type SiteOptions } from './site-options.js'; // 默认选项与类型

/** 构造一份仅用于悬浮层的选项：关掉分享与联系，只保留快拉键口径 */
function options(overrides: Partial<SiteOptions> = {}): SiteOptions {
  return { ...DEFAULT_SITE_OPTIONS, shareEnabled: false, floatingContact: false, ...overrides }; // 覆盖项并入
} // options 结束

/** 写入模拟滚动几何：视口高固定 768，文档高与当前滚动距离按用例给定 */
function setGeometry(scrollY: number, scrollHeight: number): void {
  Object.defineProperty(window, 'scrollY', { configurable: true, value: scrollY }); // 当前滚动距离
  Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: scrollHeight }); // 文档总高
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 }); // 视口高
} // setGeometry 结束

afterEach(() => {
  cleanup(); // 卸载组件，避免用例间状态串扰
  vi.restoreAllMocks(); // 还原 mock 与原型方法
}); // 收尾结束

describe('悬浮 rail 双向快拉键显隐', () => {
  it('顶部且无可滚动余量时，↑ ↓ 都不出现', () => {
    setGeometry(0, 900); // 文档仅比视口高 132px，不足一屏余量
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    expect(screen.queryByTitle('回到顶部')).toBeNull(); // 顶部不出现 ↑
    expect(screen.queryByTitle('拉到底部/最新')).toBeNull(); // 顶部不出现 ↓
  }); // 用例结束

  it('异步内容加载后文档长高，未滚动也重算并显示 ↓', async () => {
    setGeometry(0, 900); // 首帧矮文档，距底余量不足一屏
    const callbacks: Array<() => void> = []; // 收集观察器回调，便于手动触发重算
    class FakeMutationObserver {
      observe = vi.fn(); // 桩：记录观察目标
      disconnect = vi.fn(); // 桩：卸载断开
      constructor(callback: () => void) { callbacks.push(callback); } // 保存回调
    } // FakeMutationObserver 结束
    vi.stubGlobal('MutationObserver', FakeMutationObserver); // 替换真实观察器
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    expect(screen.queryByTitle('拉到底部/最新')).toBeNull(); // 矮文档首帧不出现 ↓
    setGeometry(0, 2000); // 异步列表 / 图片加载后文档长高，余量充足
    await act(async () => { callbacks[0]?.(); }); // 结构变化回调触发重算（无滚动事件），包 act 刷状态
    expect(screen.queryByTitle('拉到底部/最新')).not.toBeNull(); // 长高后 ↓ 自动出现
  }); // 用例结束

  it('页面中段：距顶与距底都超过阈值，↑ ↓ 同时出现', () => {
    setGeometry(600, 2000); // 总可滚 1232，当前剩 632，两端均有余量
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    fireEvent.scroll(window); // 几何变更后重算一次边界
    expect(screen.queryByTitle('回到顶部')).not.toBeNull(); // 中段出现 ↑
    expect(screen.queryByTitle('拉到底部/最新')).not.toBeNull(); // 中段出现 ↓
  }); // 用例结束

  it('已在底部：↓ 隐藏，仅保留 ↑', () => {
    setGeometry(1232, 2000); // 已滚到最大距离，剩余为 0
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    fireEvent.scroll(window); // 重算边界
    expect(screen.queryByTitle('回到顶部')).not.toBeNull(); // 底部仍可回顶
    expect(screen.queryByTitle('拉到底部/最新')).toBeNull(); // 底部不再出现 ↓
  }); // 用例结束

  it('拉到底部开关关闭时，即使中段也不渲染 ↓', () => {
    setGeometry(600, 2000); // 中段双端有余量
    render(<FloatingActions options={options({ floatingJumpToBottom: false })} locale="zh" />); // 关闭 ↓ 开关
    fireEvent.scroll(window); // 重算边界
    expect(screen.queryByTitle('回到顶部')).not.toBeNull(); // ↑ 不受影响
    expect(screen.queryByTitle('拉到底部/最新')).toBeNull(); // ↓ 不渲染
  }); // 用例结束

  it('悬浮总开关关闭时整组不渲染', () => {
    setGeometry(600, 2000); // 中段双端有余量
    render(<FloatingActions options={options({ floatingEnabled: false })} locale="zh" />); // 总开关关闭
    expect(document.querySelector('.float-actions')).toBeNull(); // 悬浮层整体不挂载
  }); // 用例结束
}); // 显隐组结束

describe('↓ 定位行为', () => {
  it('存在内部最新消息锚点时，scrollIntoView 定位到锚点末尾', () => {
    setGeometry(600, 2000); // 中段有余量，↓ 可见
    const anchor = document.createElement('div'); // 会话消息末尾锚点
    anchor.setAttribute('data-scroll-bottom', ''); // 内部锚点标识
    const scrollIntoView = vi.fn(); // 锚点定位断言桩
    Object.defineProperty(anchor, 'scrollIntoView', { value: scrollIntoView, configurable: true }); // 绑定桩方法
    document.body.appendChild(anchor); // 挂到文档供查询
    const scrollTo = vi.fn(); // 窗口滚动断言桩
    window.scrollTo = scrollTo; // 替换窗口滚动
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    fireEvent.scroll(window); // 重算边界使 ↓ 出现
    fireEvent.click(screen.getByTitle('拉到底部/最新')); // 点击 ↓
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'end' }); // 命中内部锚点
    expect(scrollTo).not.toHaveBeenCalled(); // 不叠加窗口滚动
    anchor.remove(); // 清理锚点
  }); // 用例结束

  it('无内部锚点时，回退窗口平滑滚到文档底部', () => {
    setGeometry(600, 2000); // 总可滚 1232
    const scrollTo = vi.fn(); // 窗口滚动断言桩
    window.scrollTo = scrollTo; // 替换窗口滚动
    render(<FloatingActions options={options()} locale="zh" />); // 渲染悬浮层
    fireEvent.scroll(window); // 重算边界使 ↓ 出现
    fireEvent.click(screen.getByTitle('拉到底部/最新')); // 点击 ↓
    expect(scrollTo).toHaveBeenCalledWith({ top: 1232, behavior: 'smooth' }); // 回退整页滚到底
  }); // 用例结束

  it('按钮带中英双语无障碍标签与标题', () => {
    setGeometry(600, 2000); // 中段双端有余量
    render(<FloatingActions options={options()} locale="en-US" />); // 英文界面
    fireEvent.scroll(window); // 重算边界
    const bottom = screen.getByLabelText('Jump to latest'); // 无障碍标签可定位
    expect(bottom.title).toBe('Jump to bottom'); // title 同步英文
    expect(bottom.className).toContain('float-btn'); // 复用既有 ≥44px 热区样式类
  }); // 用例结束
}); // 定位行为组结束
