// 圈子筛选 / 端到端：关键词命中收窄列表、无结果关键词展示空态、点重置恢复全量。
// 本地由 helper 建一个确定性公开圈子作为筛选对象；外部只读环境不注册 / 造数据，只跑匿名可读部分。
import { expect, test, type Locator } from '@playwright/test';
import { assertCleanConsole, watchPageErrors } from '../helpers/console-errors'; // 引入依赖、类型或本地模块绑定
import {
  E2E_CIRCLE_NAME,
  E2E_CIRCLE_SLUG,
  ensureE2eCircle,
  ensureE2eSession,
  isExternalTarget,
} from '../helpers/auth'; // 执行当前业务步骤

/** 必然无结果的关键词：随机串，不命中任何种子 / e2e 圈子 */
const NO_RESULT_KEYWORD = 'zzz-no-such-circle-9999';

/** 轮询等待至少一张卡片落地，抵消移动端异步渲染 / 防抖请求滞后 */
async function waitAtLeastOne(cards: Locator): Promise<void> {
  await expect.poll(async () => await cards.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1); // 执行当前业务步骤
} // 代码块结束

/** 轮询等待卡片清空，避免读到切换前的残留列表 */
async function waitEmpty(cards: Locator): Promise<void> {
  await expect.poll(async () => await cards.count(), { timeout: 15_000 }).toBe(0); // 执行当前业务步骤
} // 代码块结束

test.describe('圈子筛选', () => {
  test('关键词命中收窄列表，无结果关键词展示空态，重置恢复全量', async ({ page }, testInfo) => {
    const errs = watchPageErrors(page); // 先挂监听再访问
    const baseURL = String(testInfo.project.use.baseURL ?? 'http://localhost:5173'); // 常量 baseURL：保存固定配置或一次性派生值

    // 本地链路：注册 e2e 账号并确保专用公开圈子存在；外部只读环境跳过造数
    let seeded = false;
    if (!isExternalTarget()) { // 条件判断：成立时进入该分支
      const session = await ensureE2eSession(baseURL); // 常量 session：保存固定配置或一次性派生值
      test.skip(!session, '本地 API 未开放注册且无既有 e2e 测试账号，登录态造圈步骤跳过'); // 执行当前业务步骤
      const slug = await ensureE2eCircle(baseURL, session.access_token); // 常量 slug：保存固定配置或一次性派生值
      seeded = slug === E2E_CIRCLE_SLUG; // 执行当前业务步骤
    } // 代码块结束

    await page.goto('/circles'); // 执行当前业务步骤
    const search = page.locator('input[type="search"]'); // 关键词搜索框
    await expect(search).toBeVisible(); // 执行当前业务步骤
    const cards = page.locator('article.tool-card'); // 圈子卡片

    // 等待首屏骨架结束（卡片或空态二选一落地）
    await expect.poll(async () => (await page.locator('.list-skeleton').count()) === 0, { timeout: 15_000 }).toBe(true);
    if (seeded) await waitAtLeastOne(cards); // 全量清单含 e2e 圈子

    // 命中关键词：列表收窄到 e2e 圈子，卡片标题可见
    if (seeded) {
      await search.fill(E2E_CIRCLE_NAME); // 执行当前业务步骤
      await expect(cards.first()).toBeVisible(); // 执行当前业务步骤
      await waitAtLeastOne(cards); // 执行当前业务步骤
      await expect(cards.first()).toContainText(E2E_CIRCLE_NAME); // 执行当前业务步骤
    } // 代码块结束

    // 无结果关键词：展示空态标题，且无卡片残留
    await search.fill(NO_RESULT_KEYWORD);
    await expect(page.getByText('没有匹配的圈子')).toBeVisible(); // 执行当前业务步骤
    await waitEmpty(cards); // 执行当前业务步骤

    // 重置：关键词清空，恢复全量清单
    await page.getByRole('button', { name: '重置' }).click();
    await expect(search).toHaveValue(''); // 执行当前业务步骤
    if (seeded) { // 条件判断：成立时进入该分支
      await expect(cards.first()).toBeVisible(); // 执行当前业务步骤
      await waitAtLeastOne(cards); // 执行当前业务步骤
    } // 代码块结束

    assertCleanConsole(errs); // 未登记的 console.error / pageerror 必须为 0
  }); // 代码块结束
}); // 代码块结束
