// 首页 / 端到端：首屏关键标题与入口卡存在，console.error 与 pageerror 为 0。
import { expect, test } from '@playwright/test';
import { assertCleanConsole, watchPageErrors } from '../helpers/console-errors';
import { contrastRatio, readThemeSnapshot, THEME_MODE_KEY } from '../helpers/theme';

test.describe('门户首页', () => {
  test('首屏主标题与三张入口卡存在，且无运行期错误', async ({ page }) => {
    const errs = watchPageErrors(page); // 先挂监听再访问，避免漏掉首屏错误
    await page.goto('/');

    // 主标题：门户 hero 文案（中文口径）
    await expect(page.locator('h1', { hasText: '内容、社区与交易' })).toBeVisible();
    // 三张入口卡：社区 / 聊天 / 个人中心
    const entries = page.locator('.home-entry');
    await expect(entries).toHaveCount(3);
    // hero 两个行动按钮可见可点
    await expect(page.getByRole('button', { name: '进入社区' })).toBeVisible();
    await expect(page.getByRole('button', { name: '浏览圈子' })).toBeVisible();

    assertCleanConsole(errs); // 未登记的 console.error / pageerror 必须为 0
  });

  test('明暗偏好写入本地后生效：暗色令牌链路与正文/链接对比度达标', async ({ page }) => {
    const errs = watchPageErrors(page); // 先挂监听再访问
    await page.goto('/');

    // 浅色基线：卡片文字 on 卡片表面对比度先过一遍 AA 口径
    const light = await readThemeSnapshot(page);
    const lightCard = contrastRatio(light.cardText as string, light.entryCardBg as string);
    expect(lightCard, '浅色卡片文字 on 卡片表面对比度应 ≥ 4.5:1').not.toBeNull();
    expect(lightCard as number).toBeGreaterThanOrEqual(4.5);

    // 写入访客暗色偏好并刷新：applyThemeMode 必须从本地键恢复 <html data-theme="dark">
    await page.evaluate((key) => localStorage.setItem(key, 'dark'), THEME_MODE_KEY);
    await page.reload();
    await expect(page.locator('html[data-theme="dark"]')).toHaveCount(1);

    const dark = await readThemeSnapshot(page);
    expect(dark.mode).toBe('dark');
    // 令牌引用已落到根上：主色 / 表面族不是空串
    expect(dark.rootPrimary.length).toBeGreaterThan(0);
    expect(dark.rootSurface.length).toBeGreaterThan(0);
    // 关键元素消费令牌：主按钮由主色族提供底色或渐变（渐变落在 background-image），文字色非空
    expect(dark.primaryBtnColor).not.toBeNull();
    expect(dark.primaryBtnColor as string).not.toBe('');
    const btnPaints = dark.primaryBtnBg !== 'rgba(0, 0, 0, 0)' || dark.primaryBtnImage !== 'none';
    expect(btnPaints, '主按钮必须由令牌主色族提供底色或渐变').toBe(true);
    // 入口卡片表面色必须是实色，不能落到透明兜底
    expect(dark.entryCardBg).not.toBeNull();
    expect(dark.entryCardBg as string).not.toBe('rgba(0, 0, 0, 0)');

    // 暗色卡片文字 on 卡片表面 ≥ 4.5:1（AA 文本口径）
    const darkCard = contrastRatio(dark.cardText as string, dark.entryCardBg as string);
    expect(darkCard, '暗色卡片文字 on 卡片表面对比度应 ≥ 4.5:1').not.toBeNull();
    expect(darkCard as number).toBeGreaterThanOrEqual(4.5);
    // 暗色链接 on 页面底色 ≥ 4.5:1；主区无链接时跳过该项
    if (dark.linkColor) {
      const darkLink = contrastRatio(dark.linkColor, dark.bodyBg);
      expect(darkLink, '暗色链接 on 页面底色对比度应 ≥ 4.5:1').not.toBeNull();
      expect(darkLink as number).toBeGreaterThanOrEqual(4.5);
    }

    assertCleanConsole(errs); // 未登记的 console.error / pageerror 必须为 0
  });
});
