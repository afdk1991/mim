// SEO 工具纯函数测试：规范链接生成与 sitemap URL 清单。
// 不启动浏览器、不打网络；只验证字符串拼接与公开 / 私域口径的可测试部分。
import { describe, expect, it } from 'vitest'; // vitest 编排
import { canonicalUrl, sitemapUrls, INDEXABLE_VIEWS, LEGAL_SEGMENTS } from './seo'; // 被测工具
import { LEGAL_KINDS } from '../router'; // 合规子类型清单：核对派生单一真源

describe('canonicalUrl 规范链接生成', () => { // 规范链接套件
  it('首页指向站点根，去除 origin 尾斜杠', () => { // 首页用例
    expect(canonicalUrl('home', 'https://zy.laal.top/')).toBe('https://zy.laal.top/'); // 根 URL
  }); // 首页用例结束

  it('其余视图用真实路径段', () => { // 视图段用例
    expect(canonicalUrl('community', 'https://zy.laal.top')).toBe('https://zy.laal.top/community'); // 社区段
    expect(canonicalUrl('circles', 'https://zy.laal.top')).toBe('https://zy.laal.top/circles'); // 圈子段
    expect(canonicalUrl('legal', 'https://zy.laal.top')).toBe('https://zy.laal.top/legal'); // 合规段
    expect(canonicalUrl('login', 'https://zy.laal.top')).toBe('https://zy.laal.top/signin'); // 登录视图→对外 signin 段（运行时可生成，但不进 sitemap）
  }); // 视图段用例结束

  it('子路径部署保留挂载前缀且无双斜杠', () => { // base 用例
    expect(canonicalUrl('home', 'https://afdk1991.github.io', '/mim/')).toBe('https://afdk1991.github.io/mim/'); // 子路径首页
    expect(canonicalUrl('community', 'https://afdk1991.github.io/', '/mim/')).toBe('https://afdk1991.github.io/mim/community'); // 子路径社区，origin 尾斜杠被清理
  }); // base 用例结束

  it('合规子页按 sub 生成各自 URL，不归一到 /legal', () => { // 子页一页一 URL 用例
    expect(canonicalUrl('legal', 'https://zy.laal.top', '/', 'privacy')).toBe('https://zy.laal.top/legal/privacy'); // 隐私政策
    expect(canonicalUrl('legal', 'https://zy.laal.top', '/', 'help')).toBe('https://zy.laal.top/legal/help'); // 帮助中心
    expect(canonicalUrl('legal', 'https://zy.laal.top')).toBe('https://zy.laal.top/legal'); // 无 sub 仍指向索引页
  }); // 子页一页一 URL 用例结束

  it('子页前缀在挂载前缀之后，且非合规视图忽略 sub', () => { // 拼接顺序用例
    expect(canonicalUrl('legal', 'https://afdk1991.github.io', '/mim/', 'terms')).toBe('https://afdk1991.github.io/mim/legal/terms'); // 子路径部署的合规子页
    expect(canonicalUrl('community', 'https://zy.laal.top', '/', 'privacy')).toBe('https://zy.laal.top/community'); // 非合规视图不受 sub 影响
  }); // 拼接顺序用例结束
}); // 规范链接套件结束

describe('sitemapUrls 站点地图清单', () => { // 站点地图套件
  it('包含首页与全部公开视图根 URL', () => { // 公开覆盖用例
    const urls = sitemapUrls('https://zy.laal.top'); // 生成清单
    for (const view of INDEXABLE_VIEWS) { // 逐公开视图
      expect(urls).toContain(canonicalUrl(view, 'https://zy.laal.top')); // 根 URL 必在清单
    } // 遍历结束
  }); // 公开覆盖用例结束

  it('包含四类合规子页', () => { // 合规子页用例
    const urls = sitemapUrls('https://zy.laal.top'); // 生成清单
    for (const kind of LEGAL_SEGMENTS) { // 逐子页
      expect(urls).toContain(`https://zy.laal.top/legal/${kind}`); // 子页 URL 必在清单
    } // 遍历结束
  }); // 合规子页用例结束

  it('排除私域与交互页，且无重复项', () => { // 私域排除用例
    const urls = sitemapUrls('https://zy.laal.top'); // 生成清单
    expect(urls.some((u) => /\/(account|chat|checkout|pay-return|signin|not-found)(\/|$)/.test(u))).toBe(false); // 不含私域段
    expect(new Set(urls).size).toBe(urls.length); // 无重复（首页根与 roots[0] 已去重）
    expect(urls).toContain('https://zy.laal.top/legal'); // 合规中心索引页必须收录（对应真实落点）
  }); // 私域排除用例结束

  it('LEGAL_SEGMENTS 派生自 router 的 LEGAL_KINDS（单一真源）', () => { // 派生一致性用例
    expect([...LEGAL_SEGMENTS]).toEqual([...LEGAL_KINDS]); // 两处清单不再各自硬编码
    for (const kind of LEGAL_KINDS) { // 逐子类型
      expect(sitemapUrls('https://zy.laal.top')).toContain(canonicalUrl('legal', 'https://zy.laal.top', '/', kind)); // 子页复用规范拼法
    } // 遍历结束
  }); // 派生一致性用例结束
}); // 站点地图套件结束
