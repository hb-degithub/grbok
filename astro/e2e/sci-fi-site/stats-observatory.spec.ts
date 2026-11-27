/**
 * 公开观测站 `/stats` 的浏览器验收（计划 Task 8 Step 5）。
 *
 * 覆盖矩阵由 playwright.config.ts 固定：desktop 1440 × mobile 390，各跑 light / dark。
 * 夹具只 mock 两个外部依赖（`/api/analytics/overview` 与 `/world-zh.json`），
 * 其余（SSR、Astro 静态资源、React 水合、ECharts 画布）都是真实执行。
 *
 * 断言重点不是像素，而是：
 * 1. 唯一 h1 = 观测站叙事，更新时间来自真实 `meta.generatedAt`；
 * 2. 四项指标、趋势等价表、全球足迹、热门内容 / 来源都渲染；
 * 3. 默认 2D，Globe3D 的 chunk 不会在未点击时被加载；
 * 4. 时间筛选写回 URL 并重新取数；排行选中与详情联动；
 * 5. 没有横向溢出，也没有非预期 console error。
 */
import { test, expect } from '@playwright/test';
import {
  ANALYTICS_OVERVIEW_ROUTE,
  collectErrors,
  expectCleanErrors,
  expectNoHorizontalOverflow,
  mockAnalyticsOverview,
  mockPocketBase,
  mockWorldMap,
  openRoute,
  scrollThrough,
  statsOverview,
  themeOf,
} from './fixtures';

test('@stats 观测站：唯一 h1 / 真实更新时间 / 趋势 / 地图 / 排行 / 无溢出', async ({ page }, testInfo) => {
  const tag = `stats @ ${testInfo.project.name}`;
  const errors = collectErrors(page);
  // 顺序要紧：先装通用 PB mock，再装更精确的 analytics / 地图路由（后者优先）。
  await mockPocketBase(page);
  await mockAnalyticsOverview(page, '30d');
  await mockWorldMap(page);

  const response = await openRoute(page, themeOf(testInfo.project.name), '/stats');
  expect(response?.status(), `${tag} HTTP 状态`).toBe(200);

  // 唯一 h1 是观测站叙事（导航名称仍是「访问统计」）。
  await expect(page.locator('h1:visible'), `${tag} 可见 h1`).toHaveCount(1);
  await expect(page.locator('h1:visible')).toHaveText('每一次到访，都有回响。');

  // 指标来自服务端 DTO，不是本地伪造。
  await expect(page.getByTestId('metric-readouts')).toBeVisible();
  await expect(page.getByTestId('metric-value-pageViews')).toHaveText('1,234');
  await expect(page.getByTestId('observatory-window')).toContainText('2026-10-29');
  await expect(page.getByTestId('observatory-window')).toContainText('2026-11-27');

  // 真实更新时间：<time datetime> 就是服务端生成的 ISO 时间。
  await expect(page.getByTestId('observatory-freshness').locator('time'))
    .toHaveAttribute('datetime', '2026-11-27T05:30:00.000Z');

  // 趋势：图表懒加载，但等价数据表立即可读。
  await scrollThrough(page);
  await expect(page.getByRole('region', { name: /访问趋势数据表/ })).toBeVisible();
  // 30 天夹具带 previousSeries（与当前完整日等长）：对比列必须真的出现，
  // 页面也不该再解释「本次响应没有序列」。
  await expect(page.getByRole('columnheader', { name: /上一周期浏览量/ })).toBeVisible();
  await expect(page.getByTestId('compare-note')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '全球足迹' })).toBeVisible();

  // 排行只有热度档位，不含国家级精确数字；小样本国家不披露计数。
  const ranking = page.getByTestId('geo-ranking');
  await expect(ranking).toBeVisible();
  await expect(ranking).toContainText('中国');
  await expect(ranking).toContainText('热度：高');
  await expect(ranking).not.toContainText('次浏览');
  const smallNote = page.getByTestId('geo-small-note');
  await expect(smallNote).toBeVisible();
  expect(await smallNote.innerText()).not.toMatch(/[0-9]/);

  // 2D 默认；3D 只在用户主动切换后动态加载（未点击就不得出现 Globe3D 资源）。
  await expect(page.getByRole('tab', { name: '2D' })).toHaveAttribute('aria-selected', 'true');
  const resources = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((entry) => (entry as PerformanceResourceTiming).name));
  expect(resources.filter((url) => /Globe3D|three/i.test(url)), `${tag} 未点击就加载了 3D 资源`).toEqual([]);

  await expectNoHorizontalOverflow(page, tag);
  expectCleanErrors(errors, tag);
});

test('@stats 时间筛选写回 URL，地理选中与详情联动', async ({ page }, testInfo) => {
  const tag = `stats-filter @ ${testInfo.project.name}`;
  const errors = collectErrors(page);
  const requestedRanges: string[] = [];

  await mockPocketBase(page);
  // 按请求里的 range / compare 返回对应窗口，证明 UI 展示的是新范围的数据。
  await page.route(ANALYTICS_OVERVIEW_ROUTE, (route) => {
    const url = new URL(route.request().url());
    const range = (url.searchParams.get('range') ?? '30d') as '7d' | '30d' | '90d' | '1y' | 'all';
    const compare = url.searchParams.get('compare') === 'previous';
    requestedRanges.push(range);
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify(statsOverview(range, { compare })),
    });
  });
  await mockWorldMap(page);

  await openRoute(page, themeOf(testInfo.project.name), '/stats');
  await expect(page.getByTestId('metric-readouts')).toBeVisible();

  // 7 天：按钮高亮 + URL 写回 + 真实重新取数 + 窗口更新。
  await page.getByRole('button', { name: '近 7 天' }).click();
  await expect(page).toHaveURL(/[?&]range=7d/);
  await expect.poll(() => requestedRanges.at(-1), { message: `${tag} 未按 7d 重新请求` }).toBe('7d');
  await expect(page.getByRole('button', { name: '近 7 天' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('observatory-window')).toContainText('2026-11-21');

  // 90 天：后端口径明确不可比（RANGE_90D_NOT_COMPARABLE，previousSeries=[]）。
  // 页面必须照实说「暂无可比历史」，不画对比列，也不能误说「环比已关闭」。
  await page.getByRole('button', { name: '近 90 天' }).click();
  await expect(page).toHaveURL(/[?&]range=90d/);
  await expect.poll(() => requestedRanges.at(-1), { message: `${tag} 未按 90d 重新请求` }).toBe('90d');
  await expect(page.getByTestId('observatory-window')).toContainText('2026-08-30');
  await expect(page.getByTestId('metric-compare')).toHaveText('暂无可比历史');
  await expect(
    page.getByRole('region', { name: /访问趋势数据表/ }).getByRole('columnheader', {
      name: /上一周期浏览量/,
    }),
  ).toHaveCount(0);
  // 指标卡与趋势卡各自说一次（同页两处），但都不是「环比已关闭」。
  await expect(page.getByRole('region', { name: '浏览趋势' }).getByText('暂无可比历史')).toBeVisible();
  await expect(page.getByTestId('observatory').getByText('环比已关闭')).toHaveCount(0);
  await expect(page.getByTestId('compare-note')).toHaveCount(0);

  // 全部历史：按月汇总，没有下钻入口，同样没有环比。
  await page.getByRole('button', { name: '全部历史' }).click();
  await expect(page).toHaveURL(/[?&]range=all/);
  await expect(page.getByTestId('observatory')).toHaveAttribute('data-range', 'all');
  // 页面级说明与岛屿内提示都会提到「按月汇总」，这里只断言岛屿内的那句。
  await expect(page.getByTestId('observatory').getByText(/按月汇总/)).toBeVisible();
  await expect(page.getByRole('button', { name: /明细|下钻/ })).toHaveCount(0);
  await expect(page.getByTestId('metric-compare')).toHaveText('暂无可比历史');

  // 地理选中：点排行 → 地图/详情共享同一状态。
  await scrollThrough(page);
  const china = page.getByRole('button', { name: /中国/ }).first();
  await china.click();
  await expect(china).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('geo-detail')).toContainText('已选中');
  await expect(page.getByTestId('geo-detail')).toContainText('中国');
  await expect(page.getByTestId('geo-detail')).toContainText('热度：高');

  const usa = page.getByRole('button', { name: /美国/ }).first();
  await usa.click();
  await expect(usa).toHaveAttribute('aria-pressed', 'true');
  await expect(china).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[role="region"][aria-label="全球足迹"]')).toHaveAttribute('data-selected', 'US');

  await expectNoHorizontalOverflow(page, tag);
  expectCleanErrors(errors, tag);
});

test('@stats compare=0 时指标卡与趋势卡一致说明「环比已关闭」', async ({ page }, testInfo) => {
  const tag = `stats-compare-off @ ${testInfo.project.name}`;
  const errors = collectErrors(page);
  const requestedCompare: string[] = [];

  await mockPocketBase(page);
  // 夹具按请求回显 compare：离线不应出现「能请求到对比序列」的假象。
  await page.route(ANALYTICS_OVERVIEW_ROUTE, (route) => {
    const url = new URL(route.request().url());
    const range = (url.searchParams.get('range') ?? '30d') as '7d' | '30d' | '90d' | '1y' | 'all';
    // 服务端请求只在开启时发 `compare=previous`；关闭时不发参数。
    const compare = url.searchParams.get('compare') === 'previous';
    requestedCompare.push(compare ? 'on' : 'off');
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify(statsOverview(range, { compare })),
    });
  });
  await mockWorldMap(page);

  await openRoute(page, themeOf(testInfo.project.name), '/stats?compare=0');
  await expect(page.getByTestId('metric-readouts')).toBeVisible();

  // 关闭状态真的没进请求（不带 compare=1）。
  await expect.poll(() => requestedCompare.at(-1), { message: `${tag} 请求仍带 compare` }).toBe('off');

  // 指标卡与趋势卡是同一口径：都说「环比已关闭」，而不是「暂无可比历史」。
  await expect(page.getByTestId('metric-compare')).toHaveText('环比已关闭');
  await expect(page.getByTestId('trend-compare-disabled')).toContainText('环比已关闭');
  await expect(page.getByTestId('metric-compare')).not.toContainText('暂无可比历史');
  await expect(page.getByTestId('observatory')).not.toContainText('暂无可比历史');
  await expect(page.getByTestId('compare-note')).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: /访问趋势数据表/ }).getByRole('columnheader', {
      name: /上一周期浏览量/,
    }),
  ).toHaveCount(0);

  await expectNoHorizontalOverflow(page, tag);
  expectCleanErrors(errors, tag);
});
