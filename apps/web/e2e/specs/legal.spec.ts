// 合规静态页 / 端到端：四条链路各有 h1、正文 > 200 字，地址栏子路径段保留不折叠成 /legal。
import { expect, test } from '@playwright/test';
import { assertCleanConsole, watchPageErrors } from '../helpers/console-errors';

/** 四篇合规文档：子段 → 主标题（与 Legal.tsx 的 DOCS 一一对应） */
const LEGAL_CASES = [
  { kind: 'privacy', title: '隐私政策' },
  { kind: 'terms', title: '用户协议' },
  { kind: 'refund', title: '退款与售后说明' },
  { kind: 'help', title: '帮助中心' },
] as const;

test.describe('合规静态页', () => {
  // 循环体：逐项处理集合元素
  for (const item of LEGAL_CASES) {
    test(`/legal/${item.kind} 渲染主标题、正文超 200 字且子段保留`, async ({ page }) => {
      const errs = watchPageErrors(page); // 先挂监听再访问
      await page.goto(`/legal/${item.kind}`);

      // 子段必须保留：地址栏仍是 /legal/<kind>，不能被规整折叠成 /legal
      await expect(page).toHaveURL(new RegExp(`/legal/${item.kind}(\\?|$)`));
      // 主标题 h1 与文档登记一致
      await expect(page.locator('.legal-page h1')).toHaveText(item.title);
      // 正文长度判白屏：分节标题 + 段落合计 > 200 字
      const body = (await page.locator('.legal-page').innerText()).trim();
      expect(body.length).toBeGreaterThan(200);

      // canonical 必须指向自身子页（此前四个子页统一归一到 /legal 造成重复内容）
      const href = await page.locator('link[rel="canonical"]').getAttribute('href');
      expect(href).toMatch(new RegExp(`/legal/${item.kind}$`));
      assertCleanConsole(errs); // 未登记的 console.error / pageerror 必须为 0
    });
  }

  // 2026-12-01 修复回归：sitemap 收录的 /legal 此前渲染独立 404 + noindex，现应为真实可达索引页
  test('/legal 渲染合规中心索引页且 canonical 指向自身', async ({ page }) => {
    const errs = watchPageErrors(page); // 先挂监听再访问
    await page.goto('/legal');
    await expect(page.locator('.legal-page h1')).toHaveText('合规中心'); // 索引页标题，非 404
    await expect(page.locator('.legal-index-card')).toHaveCount(4); // 四篇文档入口卡片
    const href = await page.locator('link[rel="canonical"]').getAttribute('href'); // 运行时注入的规范链接
    expect(href).toMatch(/\/legal$/); // 指向自身而非归一到首页
    const robots = await page.locator('meta[name="robots"]').getAttribute('content'); // 运行时收录口径
    expect(robots).toContain('index'); // 公开页应可收录，不得是 noindex
    assertCleanConsole(errs); // 控制台零错误
  });

  // 站内切换后 canonical 必须随 route.sub 更新（effect 依赖数组漏 sub 会停留上一个子页）
  test('页脚切换合规子页后 canonical 同步更新', async ({ page }) => {
    await page.goto('/legal/privacy'); // 先落隐私政策
    await page.getByRole('button', { name: '用户协议' }).first().click(); // 点页脚用户协议入口
    await expect(page.locator('.legal-page h1')).toHaveText('用户协议'); // 视图已切换
    const href = await page.locator('link[rel="canonical"]').getAttribute('href'); // 复读规范链接
    expect(href).toMatch(/\/legal\/terms$/); // 必须变为当前子页，不能停在 privacy
  });
});
