/**
 * 聊天消息文本分段 / 折叠纯函数测试（2026-11-29，A6 气泡）。
 *
 * 不启动浏览器；覆盖安全链接判定、普通文本与外链分段、长文本折叠阈值边界。
 */

import { describe, expect, it } from 'vitest'; // vitest 编排
import { COLLAPSE_THRESHOLD, isLongText, isSafeLink, splitTextSegments } from './format.js'; // 待测纯函数

describe('isSafeLink：安全外链判定', () => {
  it('只放行 http / https，拦截 javascript / data / mailto 等伪协议', () => {
    expect(isSafeLink('https://example.com/a')).toBe(true); // https 通过
    expect(isSafeLink('http://example.com/a')).toBe(true); // http 通过
    expect(isSafeLink('HTTP://EXAMPLE.COM')).toBe(true); // 大写协议归一通过
    expect(isSafeLink('javascript:alert(1)')).toBe(false); // 脚本协议拦截
    expect(isSafeLink('data:text/html,x')).toBe(false); // data 协议拦截
    expect(isSafeLink('mailto:a@example.com')).toBe(false); // 邮件协议不作为外链
  });
});

describe('splitTextSegments：文本 / 外链分段', () => {
  it('纯文本只产出一个 text 片段', () => {
    const segs = splitTextSegments('你好，世界'); // 纯文本输入，仅走 text 分段
    expect(segs).toHaveLength(1); // 只产出一个片段
    expect(segs[0]).toMatchObject({ kind: 'text', value: '你好，世界' }); // 片段类型与原文一致
  });

  it('句中 http 链接切为 link 片段，前后文本保留为 text 片段', () => {
    const segs = splitTextSegments('看这里 https://example.com/a?b=1 详情'); // 文本夹一条外链
    expect(segs.map((s) => s.kind)).toEqual(['text', 'link', 'text']); // 前后文本、中间链接依次落位
    expect(segs[1].url).toBe('https://example.com/a?b=1'); // 链接片段回读原始 URL
  });

  it('非 http/https 命中不挂 href，按普通文本展示', () => {
    const segs = splitTextSegments('点击 javascript:alert(1) 试试'); // 伪协议串入文本
    expect(segs.every((s) => s.kind === 'text')).toBe(true); // 不挂 href，整体按文本展示
  });

  it('多个链接依次分段', () => {
    const segs = splitTextSegments('https://a.com 与 https://b.com'); // 连续两条外链
    expect(segs.map((s) => s.kind)).toEqual(['link', 'text', 'link']); // 两条链接各自成片段，中间留文本
  });
});

describe('isLongText：长文本折叠阈值', () => {
  it('阈值内不算长文本，超过阈值即需要折叠', () => {
    expect(isLongText('a'.repeat(COLLAPSE_THRESHOLD))).toBe(false); // 等于阈值不折叠
    expect(isLongText('a'.repeat(COLLAPSE_THRESHOLD + 1))).toBe(true); // 超一位即折叠
  });
});
