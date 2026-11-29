// @vitest-environment jsdom
/**
 * 本地偏好纯函数测试（2026-11-29，二轮收口）。
 *
 * 在 jsdom 内跑真实 localStorage，覆盖：偏好读写与字段白名单、脏值回落、
 * 搜索历史 / 最近浏览的去重、LRU 置顶与上限淘汰；不发网络请求、不接后端。
 */

import { afterEach, describe, expect, it } from 'vitest'; // vitest 编排
import { // 待测纯函数
  pushRecentThread,
  pushSearchHistory,
  readCommunityPrefs,
  readGalleryPrefs,
  readRecentThreads,
  readSearchHistory,
} from './local-prefs.js'; // 被测模块

afterEach(() => { // 每个用例前清空本地记录，避免跨用例串数据
  localStorage.clear(); // 清空全部偏好键
});

describe('社区 / 图库偏好：读写与字段白名单', () => {
  it('社区偏好只保留白名单字段，多余键与脏值丢弃', () => {
    localStorage.setItem('mim.community.prefs.v1', JSON.stringify({ board: 'forum', kind: 'image', sort: 'latest', unknown: 'x' })); // 夹带未知键的脏记录
    expect(readCommunityPrefs()).toEqual({ board: 'forum', kind: 'image', sort: 'latest' }); // 未知键不落盘
  });

  it('图库偏好排序只认三档枚举，非法排序回落丢弃', () => {
    localStorage.setItem('mim.gallery.prefs.v1', JSON.stringify({ sort: 'hot', board_slug: 'images', favorited_only: true })); // 非法排序档 + 合法其余字段
    expect(readGalleryPrefs()).toEqual({ board_slug: 'images', favorited_only: true }); // 非法 sort 被清洗
    localStorage.setItem('mim.gallery.prefs.v1', JSON.stringify({ sort: 'oldest', board_slug: '', favorited_only: 'yes' })); // 空板块 + 非布尔收藏开关
    expect(readGalleryPrefs()).toEqual({ sort: 'oldest' }); // 空板块与非布尔开关均丢弃
  });

  it('损坏 JSON / 非对象脏值回落空默认', () => {
    localStorage.setItem('mim.community.prefs.v1', '{not-json'); // 写入损坏 JSON
    expect(readCommunityPrefs()).toEqual({}); // 回落空偏好
    localStorage.setItem('mim.gallery.prefs.v1', '[1,2,3]'); // 写入数组而非对象
    expect(readGalleryPrefs()).toEqual({}); // 回落空偏好
  });
});

describe('搜索历史：去重、LRU 置顶与上限淘汰', () => {
  it('新词插到队首，重复词提到最前而不重复登记', () => {
    pushSearchHistory('前端'); // 首条
    pushSearchHistory('AI 绘画'); // 第二条
    pushSearchHistory('前端'); // 重读首条：应置顶去重
    expect(readSearchHistory()).toEqual(['前端', 'AI 绘画']); // 队首为最近重读词
  });

  it('超出 10 条上限时淘汰最旧记录', () => {
    for (let i = 1; i <= 12; i += 1) pushSearchHistory(`词${i}`); // 写入 12 条
    const history = readSearchHistory(); // 回读
    expect(history).toHaveLength(10); // 截断到上限
    expect(history[0]).toBe('词12'); // 最新在队首
    expect(history).not.toContain('词1'); // 最旧的词1 已被淘汰
    expect(history).toContain('词3'); // 词3 起保留
  });

  it('纯空白关键词不写入历史', () => {
    pushSearchHistory('   '); // 空白词
    expect(readSearchHistory()).toEqual([]); // 不落任何记录
  });
});

describe('最近浏览：去重、LRU 置顶与上限淘汰', () => {
  it('重复浏览同一帖提到队首，不重复登记', () => {
    pushRecentThread({ id: 't1', title: '帖子一' }); // 首条
    pushRecentThread({ id: 't2', title: '帖子二' }); // 第二条
    pushRecentThread({ id: 't1', title: '帖子一' }); // 重读首帖
    expect(readRecentThreads()).toEqual([
      { id: 't1', title: '帖子一', opened_at: readRecentThreads()[0].opened_at }, // 置顶条目时刻保留
      { id: 't2', title: '帖子二', opened_at: readRecentThreads()[1].opened_at },
    ]); // 结构与顺序正确
  });

  it('超出 10 条上限时淘汰最旧浏览', () => {
    for (let i = 1; i <= 12; i += 1) pushRecentThread({ id: `t${i}`, title: `帖子${i}` }); // 写入 12 条
    const recent = readRecentThreads(); // 回读
    expect(recent).toHaveLength(10); // 截断到上限
    expect(recent[0].id).toBe('t12'); // 最新在队首
    expect(recent.some((row) => row.id === 't1')).toBe(false); // 最旧条目已淘汰
  });

  it('缺主键或标题的脏条目被跳过', () => {
    localStorage.setItem('mim.recent.threads.v1', JSON.stringify([
      { id: '', title: '无主键' }, // 空主键
      { id: 't-bad' }, // 缺标题
      'not-an-object', // 非对象
      { id: 't-ok', title: '合法条目', opened_at: '2026-11-29T00:00:00.000Z' }, // 合法条目
    ])); // 混合脏数据
    expect(readRecentThreads()).toEqual([
      { id: 't-ok', title: '合法条目', opened_at: '2026-11-29T00:00:00.000Z' }, // 仅合法条目保留
    ]);
  });
});
