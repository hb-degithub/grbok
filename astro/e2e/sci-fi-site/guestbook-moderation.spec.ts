/**
 * B9 留言板真实浏览器表单流程（Playwright，桌面浅色单 project 运行）。
 *
 * 目标（计划 2026-11-28 第 9 项）：
 * - 真实填表 → 点击提交 → 成功反馈的完整链路；
 * - pending：1 次创建 + 0 次列表刷新，显示「已提交，等待审核」；
 * - show：1 次创建 + 恰好 1 次第一页刷新；
 * - 创建失败：保留输入。
 *
 * PB 源站由本 spec 自己的 route mock 拦截（只拦 PocketBase origin），
 * 请求计数就是产品代码实际发出的请求数，不依赖组件内部字符串断言。
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import {
  collectErrors,
  expectCleanErrors,
  mockLocalPublicApis,
  openRoute,
  themeOf,
} from './fixtures';

const PB_ROUTE = /^https?:\/\/(localhost|127\.0\.0\.1):(8090|8199)\/api\//;
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

function message(id: string, content: string, status = 'show') {
  return {
    id,
    nickname: 'HB',
    content,
    created: '2026-01-01T00:00:00.000Z',
    status,
    ai_moderated: false,
    ai_verdict: '',
    ai_reason: '',
  };
}

interface GuestbookMock {
  listCount: number;
  createCount: number;
  creates: Array<Record<string, unknown>>;
  setNextStatus: (mode: 'pending' | 'show' | 'fail') => void;
  setExisting: (items: ReturnType<typeof message>[]) => void;
}

async function mockGuestbook(page: Page): Promise<GuestbookMock> {
  let nextMode: 'pending' | 'show' | 'fail' = 'pending';
  let created: Record<string, unknown> | null = null;
  let existing: ReturnType<typeof message>[] = [];
  const mock: GuestbookMock = {
    listCount: 0,
    createCount: 0,
    creates: [],
    setNextStatus: (mode) => { nextMode = mode; },
    setExisting: (items) => { existing = items; },
  };

  await mockLocalPublicApis(page);
  await page.route(PB_ROUTE, async (route: Route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/collections/guestbook_messages/records')) {
      if (request.method() === 'POST') {
        mock.createCount += 1;
        const body = JSON.parse(request.postData() || '{}');
        mock.creates.push(body);
        if (nextMode === 'fail') {
          return route.fulfill({
            status: 403,
            headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
            body: JSON.stringify({ code: 403, message: 'Forbidden', data: {} }),
          });
        }
        created = {
          id: 'e2e-created',
          nickname: String(body.nickname || ''),
          content: String(body.content || ''),
          created: '2026-11-29T00:00:00.000Z',
          status: nextMode === 'show' ? 'show' : 'pending',
          ai_moderated: false,
          ai_verdict: '',
          ai_reason: '',
        };
        return route.fulfill({
          status: 200,
          headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify(created),
        });
      }
      mock.listCount += 1;
      const items = created && nextMode === 'show'
        ? [created, ...existing]
        : existing;
      return route.fulfill({
        status: 200,
        headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({
          page: 1,
          perPage: 20,
          totalItems: items.length,
          totalPages: 1,
          items,
        }),
      });
    }
    return route.fulfill({
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ page: 1, perPage: 20, totalItems: 0, totalPages: 0, items: [] }),
    });
  });
  return mock;
}

async function waitForBoardHydration(page: Page, mock: GuestbookMock) {
  await expect(page.getByText('还没有留言，来抢沙发～')).toBeVisible({ timeout: 20_000 });
  // 空态也可能由 SSR 先渲染；等到首次列表请求落地，才证明岛屿已 hydration。
  await expect.poll(() => mock.listCount).toBeGreaterThanOrEqual(1);
}

async function submit(page: Page, nickname: string, content: string) {
  await page.getByLabel('昵称').fill(nickname);
  await page.getByPlaceholder(/说点什么吧/).fill(content);
  await page.getByRole('button', { name: '发布留言' }).click();
}

test('@guestbook B9 pending：1 次创建、0 次列表刷新，显示「已提交，等待审核」', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  const mock = await mockGuestbook(page);
  mock.setNextStatus('pending');

  await openRoute(page, themeOf(testInfo.project.name), '/guestbook');
  await waitForBoardHydration(page, mock);
  const listBefore = mock.listCount;

  await submit(page, 'HB', '等待审核的留言');

  await expect(page.getByText('已提交，等待审核')).toBeVisible();
  await expect.poll(() => mock.createCount).toBe(1);
  expect(mock.creates[0]).toMatchObject({ nickname: 'HB', content: '等待审核的留言', status: 'pending' });
  // pending 不刷新列表：提交窗口内列表请求数不变。
  expect(mock.listCount).toBe(listBefore);
  await expect(page.getByLabel('昵称')).toHaveValue('');
  await expect(page.getByPlaceholder(/说点什么吧/)).toHaveValue('');
  expectCleanErrors(errors, 'B9 pending');
});

test('@guestbook B9 show：1 次创建 + 恰好 1 次第一页刷新', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  const mock = await mockGuestbook(page);
  mock.setNextStatus('show');
  mock.setExisting([message('m1', '旧留言')]);

  await openRoute(page, themeOf(testInfo.project.name), '/guestbook');
  await expect(page.getByText('旧留言')).toBeVisible({ timeout: 20_000 });
  const listBefore = mock.listCount;

  await submit(page, 'HB', '直接公开的留言');

  await expect(page.getByText('留言已发布')).toBeVisible();
  await expect(page.getByText('直接公开的留言')).toBeVisible();
  await expect.poll(() => mock.createCount).toBe(1);
  await expect.poll(() => mock.listCount).toBe(listBefore + 1);
  // 给重复刷新留出时间窗，仍必须只有一次。
  await page.waitForTimeout(300);
  expect(mock.listCount).toBe(listBefore + 1);
  expectCleanErrors(errors, 'B9 show');
});

test('@guestbook B9 失败：保留输入、不刷新列表、不重复创建', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  const mock = await mockGuestbook(page);
  mock.setNextStatus('fail');

  await openRoute(page, themeOf(testInfo.project.name), '/guestbook');
  await waitForBoardHydration(page, mock);
  const listBefore = mock.listCount;

  await submit(page, 'HB', '失败也要留下');

  await expect.poll(() => mock.createCount).toBe(1);
  await expect(page.getByLabel('昵称')).toHaveValue('HB');
  await expect(page.getByPlaceholder(/说点什么吧/)).toHaveValue('失败也要留下');
  expect(mock.listCount).toBe(listBefore);
  // 本用例故意让创建返回 403，浏览器会把这一次网络失败记进 console；
  // 除这条预期错误外不得有 pageerror / 其它 console.error。
  expect(errors.pageErrors).toEqual([]);
  expect(errors.consoleErrors.filter((text) => !/status of 403/.test(text))).toEqual([]);
});
