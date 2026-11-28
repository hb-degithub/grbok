/**
 * G 组：文章详情（阅读路径）浏览器验收 —— 后端不可达时的 503 契约。
 *
 * 主配置（playwright.config.ts）故意把 SSR 的 PocketBase 指向不监听端口，
 * 因此详情页在这里只能走到「SSR 取数故障」分支。按 fc1d173 / R2 契约，这条
 * 分支必须返回 503 + 可读错误态，**不能**伪装成 404「文章不存在」；旧用例
 * 期待 404 是把「后端故障」误判成「记录不存在」，已按真实语义改写。
 *
 * 真实 404（PB 可达、记录确实不存在/不可读）由带真实 PB 夹具的
 * `reading-populated.spec.ts` 覆盖（R4 草稿、R7 不存在的 slug），
 * 两边各自断言自己的真实条件，不使用 skip 掩盖差异。
 *
 * 正文排版、目录锚点、评论 live region 等由 jsdom 组件测试
 * （src/components/comments/__tests__、src/components/posts/__tests__）
 * 与静态契约测试覆盖，这里不重复模拟。
 */
import { test, expect } from '@playwright/test';
import {
  collectErrors,
  expectCleanErrorsAllowingDocument503,
  expectNoHorizontalOverflow,
  installStorage,
  mockPocketBase,
  themeOf,
} from './fixtures';

test('@reading R1 后端不可达：详情页返回 503 + 错误态与返回路径（不是伪装 404）', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockPocketBase(page);
  await installStorage(page, themeOf(testInfo.project.name));

  // 不用 openRoute：需要拿到 SSR 响应状态码。加载遮罩已由 installStorage 跳过。
  const response = await page.goto('/posts/this-post-does-not-exist', { waitUntil: 'domcontentloaded' });

  // PB 不可达 → 取数失败 → 503。此刻 slug 是否真实存在无法判定，
  // 因此不能返回 404（否则会把后端故障永久伪装成「文章被删除」）。
  expect(response?.status(), 'PB 不可达时详情页必须按契约返回 503，而不是 404').toBe(503);
  expect(response?.statusText(), '503 应带明确状态文本').toBe('Service Unavailable');

  await expect(page.locator('main#main-content')).toBeVisible();
  const alert = page.locator('main [role="alert"]').first();
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Service Unavailable / 503');
  await expect(page.getByRole('heading', { name: '文章加载暂时不可用' })).toBeVisible();
  await expect(page.getByText('内容数据源连接超时，请稍后刷新页面重试。')).toBeVisible();

  // 必须与真实 404 区分：不得出现「文章不存在 / 已被删除」的 404 文案。
  await expect(page.getByRole('heading', { name: '文章不存在' })).toHaveCount(0);
  await expect(page.getByText('该文章可能已被删除，或链接中的 slug 有误。')).toHaveCount(0);

  // 错误态必须给出可读的返回路径（而不是空白页）。
  const backLinks = page.getByRole('link', { name: '返回文章列表' });
  expect(await backLinks.count(), '503 错误态应至少提供一个返回入口').toBeGreaterThanOrEqual(1);
  await expect(backLinks.first()).toBeVisible();
  expect(await backLinks.first().getAttribute('href')).toBe('/posts');

  // 故障态不应渲染半截正文或评论表单（避免把失败页当成完整文章）。
  await expect(page.locator('textarea#comment-content')).toHaveCount(0);
  await expect(page.locator('.reveal-content')).toHaveCount(0);

  await expectNoHorizontalOverflow(page, 'R1 详情 503');

  // 直接命中 503 文档本身时，浏览器必然把这次导航记成一条 503 资源错误；
  // 只放行这一条（与 /posts 的 503 契约同一处理），其余 console.error 仍算失败。
  expectCleanErrorsAllowingDocument503(errors, 'R1 详情 503');
});
