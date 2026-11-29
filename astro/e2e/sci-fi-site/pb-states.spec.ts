/**
 * 空 PB / 错误态专项。
 * 1) SSR 后端不可达：列表页在服务端直接返回 503 + 可读错误与重试入口；
 * 2) 浏览器空数据：PB 集合接口 mock 为真实空列表，列表收敛为空态而不是错误；
 * 3) 首页与标签页保留页头，列表子资源失败可在客户端展示可重试错误。
 *
 * 选择器只用稳定语义（ARIA 角色/aria-label、用户可见的语义文案），
 * 不依赖 Tailwind 工具类或 "EMPTY / 0" 这类纯装饰文本。
 */
import { test, expect } from '@playwright/test';
import { collectErrors, expectCleanErrors, mockPocketBase, openRoute, themeOf } from './fixtures';

/** 去标签后按「数字 + 语义标签」取 SSR 统计值；标签是内容语义，不是装饰类名。 */
function ssrStatValue(html: string, label: string): string | null {
  const text = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  return text.match(new RegExp(`(\\d+)\\s*${label}`))?.[1] ?? null;
}

test('@pb-state SSR PB 不可达：列表返回 503，首页保留可读入口，其余页面有明确降级', async ({ request }) => {
  const home = await request.get('/');
  expect(home.status(), '首页保留可读入口，列表失败交给客户端重试').toBe(200);
  const homeHtml = await home.text();
  expect(homeHtml).toContain('已发布文章');
  expect(homeHtml).toContain('内容标签');
  expect(ssrStatValue(homeHtml, '已发布文章'), '计数接口失败时显示 0，而非伪造文章').toBe('0');
  expect(ssrStatValue(homeHtml, '内容标签')).toBe('0');

  const posts = await request.get('/posts');
  expect(posts.status(), 'SSR 列表故障必须是 503，而不是 200 骨架/空列表').toBe(503);
  const postsHtml = await posts.text();
  expect(postsHtml).toContain('role="alert"');
  expect(postsHtml).toContain('加载失败，请稍后重试');
  expect(postsHtml).toContain('重新加载列表');

  // B17：标签索引与关系快照都失败时必须 503 + 可读错误区，
  // 旧实现把后端故障降级成「暂无标签」，读者会以为站点没有标签。
  const tags = await request.get('/tags');
  expect(tags.status(), 'B17：标签取数故障必须是 503，不能伪装成空标签页').toBe(503);
  const tagsHtml = await tags.text();
  expect(tagsHtml, '标签故障态必须给出 role="alert"').toContain('role="alert"');
  expect(tagsHtml, '标签故障态不得显示「暂无标签」').not.toContain('暂无标签');
  expect(tagsHtml).toContain('重新加载');

  // R7：归档取数故障必须与「真实空归档」区分。旧实现把异常吞成 200 +
  // 「暂无归档文章」，既误导读者也让监控看不到故障。
  const archive = await request.get('/archive');
  expect(archive.status(), 'R7：归档取数故障必须是 503，不能伪装成空归档').toBe(503);
  const archiveHtml = await archive.text();
  expect(archiveHtml, '归档故障态必须给出 role="alert" 错误区').toContain('role="alert"');
  expect(archiveHtml, '归档故障态不得显示空归档文案').not.toContain('暂无归档文章');
});

test('@pb-state 浏览器真实空数据：首页客户端 mock 收敛为空态，而不是故障', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockPocketBase(page);

  // 主配置的 SSR PB 不可达，因此首页刻意走“列表子资源失败→客户端重试”路径。
  // 浏览器 mock 的真实空列表在客户端成功后展示空态；不能用此 mock 改写 SSR 的响应。
  await openRoute(page, themeOf(testInfo.project.name), '/');
  await page.locator('section#latest').scrollIntoViewIfNeeded();
  await expect(page.locator('section#latest')).toContainText('暂无文章', { timeout: 15_000 });
  await expect(page.locator('section#latest').getByRole('alert')).toHaveCount(0);
  expectCleanErrors(errors, '空 PB 首页客户端');
});

test('@pb-state PB 不可达：/posts SSR 直接 503 + 可重试错误，不依赖水合', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  const response = await openRoute(page, themeOf(testInfo.project.name), '/posts');
  expect(response?.status(), 'SSR 后端故障必须直接返回 503').toBe(503);

  const alert = page.getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('加载失败，请稍后重试');
  await expect(alert.getByRole('link', { name: '重新加载列表' })).toBeVisible();

  // 故障在 SSR 阶段发生，浏览器 console 不再负责记录该网络错误；
  // 关键是页面没有脚本崩溃，也没有把 503 渲染成正常空列表。
  expect(errors.pageErrors, 'SSR 错误页不应产生 pageerror').toEqual([]);
  await expect(page.locator('main')).not.toContainText('暂无文章');
});
