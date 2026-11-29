// @vitest-environment jsdom
/**
 * ContentDetail 深链详情组件测试（第三轮收口 · 前台 Web 接线）。
 *
 * 在 jsdom 内渲染真实组件，只 mock 数据端点与站内路由，覆盖：
 *   - 公告 / 更新日志 / 内容流三类详情按 id 直取；
 *   - 后端 404 NOT_FOUND 分流到「条目不存在或已下线」缺失空态；
 *   - 5xx 分流到「内容加载失败」可重试空态；
 *   - 直取成功后渲染标题与正文。
 *
 * 不启动浏览器、不打真实网络；URL 拼装与错误信封口径由 endpoints.test.ts 覆盖。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'; // 测试编排与 mock
import { cleanup, fireEvent, render, screen } from '@testing-library/react'; // React 组件渲染与交互
import type { Locale } from '@mim/i18n'; // 语言标签类型
import { ContentDetail } from './ContentDetail.js'; // 待测组件
import { api, ApiError } from '../api.js'; // 被 mock 的端点集合与统一错误类型

// mock 统一接口出口：只替换会发请求的 content 详情方法，保留 ApiError 结构供 instanceof 判定
vi.mock('../api', () => ({
  api: { // 被测端点集合替身
    content: { // content 域替身
      announcement: vi.fn(), // 公告详情
      changelogEntry: vi.fn(), // 更新日志详情
      feedItem: vi.fn(), // 统一内容快照详情
    }, // content 域替身结束
  }, // 端点集合替身结束
  ApiError: class ApiError extends Error { // 与真实出口同结构的错误类替身
    readonly code: string; // 业务错误码
    readonly status: number; // HTTP 状态码
    readonly details?: unknown; // 结构化细节
    constructor(code: string, message: string, status: number, details?: unknown) { // 错误构造器
      super(message); // 基类 Error 信息
      this.name = 'ApiError'; // 类型名，供 instanceof 与名称断言
      this.code = code; // 业务错误码赋值
      this.status = status; // HTTP 状态码赋值
      this.details = details; // 结构化细节赋值
    } // 构造器结束
  }, // 错误类替身结束
  errorText: (_locale: unknown, err: unknown) => (err instanceof Error ? err.message : String(err)), // 错误文案兜底
})); // '../api' mock 结束

// mock 社区帖子详情 / 作者公开卡：本批用例不走论坛来源 enrichment
vi.mock('../api/community.js', () => ({
  threadDetail: vi.fn(), // 帖子详情替身
  authorProfile: vi.fn(), // 作者公开卡替身
})); // 社区域 mock 结束

// mock 站内路由：只提供组件用到的跳转与路径拼装
vi.mock('../router', () => ({
  navigatePath: vi.fn(), // 跳转替身
  pathOf: vi.fn(() => '/community'), // 路径拼装替身
})); // 路由 mock 结束

const zhCN = 'zh-CN' as Locale; // 中文口径，断言中文空态标题

/** 构造后端 404 NOT_FOUND 错误，与请求出口抛出的形状一致。 */
function notFound(): ApiError {
  return new ApiError('NOT_FOUND', '条目不存在', 404); // 404 错误实例
} // notFound 结束

afterEach(() => { // 每个用例后复位渲染与 mock
  cleanup(); // 卸载上一用例渲染的组件树
  vi.clearAllMocks(); // 清空 mock 调用记录与返回值
}); // afterEach 结束

describe('ContentDetail 深链直取与错误分流', () => { // 组件行为分组开始
  it('公告详情 404 → 缺失空态「条目不存在或已下线」', async () => { // 用例：公告 404 缺失态
    vi.mocked(api.content.announcement).mockRejectedValue(notFound()); // 公告详情拒绝 404

    render(<ContentDetail locale={zhCN} kind="announcement" id="ann-x" />); // 渲染公告详情组件

    expect(await screen.findByText('条目不存在或已下线')).toBeTruthy(); // 404 走缺失空态，不显示重试
    expect(screen.queryByText('内容加载失败')).toBeNull(); // 不误报可重试失败
  }); // 用例结束

  it('更新日志详情 404 → 缺失空态', async () => { // 用例：日志 404 缺失态
    vi.mocked(api.content.changelogEntry).mockRejectedValue(notFound()); // 日志详情拒绝 404

    render(<ContentDetail locale={zhCN} kind="changelog" id="cl-x" />); // 渲染日志详情组件

    expect(await screen.findByText('条目不存在或已下线')).toBeTruthy(); // 缺失空态标题渲染
  }); // 用例结束

  it('内容流快照 404 → 缺失空态', async () => { // 用例：快照 404 缺失态
    vi.mocked(api.content.feedItem).mockRejectedValue(notFound()); // 快照详情拒绝 404

    render(<ContentDetail locale={zhCN} kind="feed" id="ci-x" />); // 渲染快照详情组件

    expect(await screen.findByText('条目不存在或已下线')).toBeTruthy(); // 缺失空态标题渲染
  }); // 用例结束

  it('5xx → 失败空态「内容加载失败」并保留重试按钮', async () => { // 用例：5xx 失败重试态
    vi.mocked(api.content.announcement).mockRejectedValue(new ApiError('INTERNAL_ERROR', 'boom', 500)); // 公告详情拒绝 5xx

    render(<ContentDetail locale={zhCN} kind="announcement" id="ann-x" />); // 渲染公告详情组件

    expect(await screen.findByText('内容加载失败')).toBeTruthy(); // 5xx 走可重试失败空态
    const retry = screen.getByText('重试'); // 重试按钮递增 attempt 触发重载
    fireEvent.click(retry); // 点击重试：当前 mock 仍拒绝，组件不崩溃
    expect(await screen.findByText('内容加载失败')).toBeTruthy(); // 重试后仍停留在失败空态
  }); // 用例结束

  it('公告直取成功后渲染标题与正文', async () => { // 用例：直取成功渲染
    vi.mocked(api.content.announcement).mockResolvedValue({ // 公告详情成功信封
      announcement: { id: 'ann-x', title: '公告标题样例', body: '公告正文内容', pinned: false, published_at: null }, // 公告字段样例
    }); // 成功信封结束

    render(<ContentDetail locale={zhCN} kind="announcement" id="ann-x" />); // 渲染公告详情组件

    expect(await screen.findByText('公告标题样例')).toBeTruthy(); // 标题渲染
    expect(screen.getByText('公告正文内容')).toBeTruthy(); // 正文经富文本渲染
  }); // 用例结束
}); // 组件行为分组结束
