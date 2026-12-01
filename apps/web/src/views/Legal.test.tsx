// @vitest-environment jsdom
/**
 * Legal 组件级测试（2026-12-01 系统性重构轮）。
 *
 * 覆盖 sitemap 收录的 /legal 修复后的两种渲染形态：
 *   - 无子类型：合规中心索引页（中英标题、四篇文档入口、骨架声明）；
 *   - 有子类型：具体合规文档（标题、目录 aria-label 按语言统一、占位段落视觉区分）；
 *   - 入口点击走 legalPath 深链接，不落回 /legal 造成死循环。
 *
 * 不启动浏览器、不打网络；站内跳转与挂载前缀用 mock 隔离。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'; // 测试编排与 mock
import { cleanup, fireEvent, render, screen } from '@testing-library/react'; // React 组件渲染与交互
import { Legal } from './Legal.js'; // 待测组件
import { navigatePath, legalPath } from '../router.js'; // 被 mock 的站内跳转与深链接

// mock 路由：只提供组件用到的三个纯函数，断言入参即可，不依赖浏览器 history
vi.mock('../router', () => ({
  navigatePath: vi.fn(), // 跳转函数：断言调用入参
  baseOf: vi.fn(() => '/'), // 挂载前缀：测试按根部署
  legalPath: vi.fn((kind: string) => `/legal/${kind}`), // 合规深链接：返回可断言的简单拼接串
}));

// 每个用例后清理 DOM 与 mock 调用记录，避免用例间相互污染
afterEach(() => {
  cleanup(); // 卸载组件树
  vi.clearAllMocks(); // 清空调用计数
}); // afterEach 结束

describe('Legal 合规中心索引页（/legal 无子段）', () => { // 索引页套件
  it('中文标题 + 四篇文档入口 + 骨架声明', () => { // 中文索引页用例
    render(<Legal locale="zh-CN" />); // 无 kind：渲染索引页
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('合规中心'); // h1 中文标题
    expect(screen.getAllByText(/结构骨架/).length).toBeGreaterThan(0); // 骨架性质显式声明（说明段 + footer 各一处）
    expect(screen.getAllByRole('button', { name: '查看文档' })).toHaveLength(4); // 四篇文档入口按钮
  }); // 中文索引页用例结束

  it('英文语言下标题与按钮切换，locale 不再空转', () => { // 英文索引页用例
    render(<Legal locale="en-US" />); // 英文语言
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Compliance Center'); // h1 英文标题
    expect(screen.getAllByRole('button', { name: 'Read document' })).toHaveLength(4); // 按钮英文
  }); // 英文索引页用例结束

  it('入口点击走 legalPath 深链接，不回退 /legal', () => { // 深链接用例
    render(<Legal locale="zh-CN" />); // 渲染索引页
    fireEvent.click(screen.getAllByRole('button', { name: '查看文档' })[0]); // 点第一个入口（隐私政策）
    expect(legalPath).toHaveBeenCalledWith('privacy'); // 由 legalPath 生成 /legal/privacy
    expect(navigatePath).toHaveBeenCalledWith('/legal/privacy'); // 跳转目标是子页而非索引页
  }); // 深链接用例结束
}); // 索引页套件结束

describe('Legal 具体文档页（/legal/<kind>）', () => { // 文档页套件
  it('渲染对应文档标题与返回合规中心入口', () => { // 文档标题用例
    render(<Legal locale="zh-CN" kind="privacy" />); // 隐私政策
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('隐私政策'); // 标题取 DOCS 单一真源
    expect(screen.getByRole('button', { name: '返回合规中心' })).toBeTruthy(); // 索引页不再是孤儿页
  }); // 文档标题用例结束

  it('目录 aria-label 按语言统一，不再中英混用', () => { // a11y 用例
    render(<Legal locale="zh-CN" kind="terms" />); // 中文用户协议
    expect(screen.getByRole('navigation', { name: '本页目录' })).toBeTruthy(); // 中文标签
    cleanup(); // 卸载后重渲染英文态
    render(<Legal locale="en-US" kind="terms" />); // 英文用户协议
    expect(screen.getByRole('navigation', { name: 'On this page' })).toBeTruthy(); // 英文标签
  }); // a11y 用例结束

  it('「待补充」占位段落以 legal-todo 弱化，不冒充已生效条款', () => { // 占位区分用例
    const { container } = render(<Legal locale="zh-CN" kind="privacy" />); // 隐私政策含多处占位
    const todos = container.querySelectorAll('p.legal-todo'); // 占位段落
    expect(todos.length).toBeGreaterThan(0); // 至少有一处占位被识别
    expect(Array.from(todos).every((p) => (p.textContent ?? '').includes('待补充'))).toBe(true); // 全部确为占位行
  }); // 占位区分用例结束
}); // 文档页套件结束
