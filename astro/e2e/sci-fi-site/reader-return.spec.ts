/**
 * R5 · 登录后回到文章中的原操作位置 —— 真实浏览器验收。
 *
 * 覆盖只有浏览器能证明的部分：
 *   1. 文章页互动区 / 评论区有稳定锚点 `#post-actions` / `#comments`（SSR 直出，无 JS 也在）；
 *   2. 游客的评论 / 点赞 / 收藏登录入口带 `?redirect=<文章路径#锚点>`；
 *   3. 从评论区登录后回到同一篇文章的 `#comments`，地址栏保锚点、页面定位到位；
 *   4. 从收藏入口登录后回到 `#post-actions`；
 *   5. 回跳后**不自动重放写操作**（没有评论/点赞/收藏的 POST，评论框仍为空）；
 *   6. 直接访问 `/login` 登录后回默认落点 `/`；
 *   7. 开放重定向参数（外站 / 协议相对 / 反斜杠 / 登录页循环）被拒绝，落回 `/`；
 *   8. 管理员即使带 redirect 也不进文章：仍然先走 TOTP 二次认证。
 *
 * 数据复用 reading-populated 的只读 PB 夹具（SSR 详情数据），浏览器侧集合接口在
 * 本文件内 mock；登录接口也 mock（真实 PB 不可用，且本用例不验证账号体系本身）。
 * 仅由 `playwright.reader-return.config.ts` 运行；主套件下整文件跳过。
 */
import { test, expect, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installStorage, isMobileProject, themeOf } from './fixtures';

test.skip(
  process.env.R5_READER_RETURN_E2E !== '1',
  'R5 回跳用例仅由 e2e/sci-fi-site/playwright.reader-return.config.ts 运行（需要已发布文章夹具）',
);

const DATASET = JSON.parse(
  readFileSync(fileURLToPath(new URL('./reading-populated-dataset.json', import.meta.url)), 'utf8'),
) as {
  publishedPost: { id: string; slug: string; title: string };
  tag: { id: string };
  comments: Array<Record<string, unknown> & { status: string; deleted?: boolean; created: string }>;
  settings: Array<{ key: string; value: unknown }>;
};

const POST_URL = `/posts/${DATASET.publishedPost.slug}`;
const COMMENT_REDIRECT = `${POST_URL}#comments`;
const ACTIONS_REDIRECT = `${POST_URL}#post-actions`;
const READER = { id: 'user-e2e-reader', email: 'reader@example.com', role: 'reader' };

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

function listBody(items: unknown[], perPage = 20) {
  return {
    page: 1,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items,
  };
}

async function fulfillJson(route: Route, body: unknown, status = 200) {
  if (route.request().method() === 'OPTIONS') {
    await route.fulfill({ status: 204, headers: CORS });
    return;
  }
  await route.fulfill({
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const APPROVED_COMMENTS = DATASET.comments.filter(
  (comment) => comment.status === 'approved' && !comment.deleted,
);

/** 浏览器侧 PocketBase 数据面（settings / 评论 / 文章 / 标签 / 关联）。 */
async function mockBrowserData(page: Page) {
  await page.route(/\/api\/collections\/settings\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody(DATASET.settings, 500)));
  await page.route(/\/api\/collections\/public_comments\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody(APPROVED_COMMENTS, 20)));
  await page.route(/\/api\/collections\/posts\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([DATASET.publishedPost], 12)));
  await page.route(/\/api\/collections\/tags\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([DATASET.tag], 1)));
  await page.route(/\/api\/collections\/post_tags\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([], 500)));
}

/**
 * PocketBase SDK 用 JWT payload 判断登录态（authStore.isValid → isTokenExpired）。
 * 任意字符串 token 会被判定为「已过期」，页面因此仍显示未登录 —— 这里构造一个
 * 只有 payload 有意义、签名不校验的测试 token。
 */
function fakeAuthToken(role: string) {
  const encode = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString('base64');
  const payload = {
    id: 'user-e2e-reader',
    type: 'auth',
    collectionId: 'pbc_users',
    role,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.e2e-signature`;
}

/** 登录接口替身：只验证「登录成功后的落点」，不验证账号体系本身。 */
async function mockAuth(page: Page, role: string) {
  // 同一页面会话里第二次登录前，表单会先撤销旧凭据；不 mock 会让登录整体失败。
  await page.route(/\/api\/blog-admin\/step-up\/revoke(\?.*)?$/, (route) =>
    fulfillJson(route, { revoked: true }));
  await page.route(/\/api\/collections\/users\/auth-with-password(\?.*)?$/, (route) =>
    fulfillJson(route, {
      token: fakeAuthToken(role),
      record: {
        id: 'user-e2e-reader',
        collectionId: 'pbc_users',
        collectionName: 'users',
        email: 'reader@example.com',
        role,
        verified: true,
      },
    }));
}

/** 管理员 TOTP 门禁：status 走「首次绑定」，setup 返回可渲染的 otpauth URI。 */
async function mockAdminTotp(page: Page) {
  await page.route(/\/api\/blog-admin\/step-up\/status(\?.*)?$/, (route) =>
    fulfillJson(route, { status: 'totp_setup_required', verified: false }));
  await page.route(/\/api\/blog-admin\/totp\/setup(\?.*)?$/, (route) =>
    fulfillJson(route, {
      uri: 'otpauth://totp/Example:reader?secret=JBSWY3DPEHPK3PXP&issuer=Example',
      base32: 'JBSWY3DPEHPK3PXP',
      mode: 'setup',
    }));
}

function watchWrites(page: Page) {
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' && request.method() !== 'PATCH' && request.method() !== 'DELETE') return;
    const path = new URL(request.url()).pathname;
    if (/\/api\/collections\/(comments|comment_likes)|post_likes|bookmarks|\/like$|\/bookmark$/.test(path)) {
      writes.push(`${request.method()} ${path}`);
    }
  });
  return writes;
}

async function openPost(page: Page, theme: 'light' | 'dark') {
  await installStorage(page, theme);
  const response = await page.goto(POST_URL, { waitUntil: 'domcontentloaded' });
  expect(response?.status(), '详情页 SSR 应返回 200').toBe(200);

  // 互动岛是 client:visible：滚到互动条才会水合，游客 title 也由水合后的
  // effect 写入。先滚动再断言，否则测的是 SSR 首帧（无 title）。
  await page.locator('#post-actions').scrollIntoViewIfNeeded();
  await expect(page.locator('#post-actions button[aria-label="点赞"]')).toHaveAttribute(
    'title',
    '请先登录后再点赞',
    { timeout: 20_000 },
  );
  return response;
}

/**
 * 评论区同样是 client:visible 的岛：滚进视口触发水合后，登录入口的 href
 * 才会从 SSR 的裸 `/login` 变成带 `?redirect=` 的地址。
 */
async function waitForCommentsHydration(page: Page) {
  await page.locator('#comments').scrollIntoViewIfNeeded();
  const link = page.locator('#comments a[data-login-return="comments"]');
  await expect(link).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(() => link.getAttribute('href'), { timeout: 20_000 })
    .toContain('/login?redirect=');
}

/** 点击登录入口后等待登录页，并确认 redirect 参数原样带到登录页。 */
async function expectLoginPageWithRedirect(page: Page, expectedRedirect: string) {
  await expect
    .poll(() => {
      const url = new URL(page.url());
      return url.pathname === '/login' ? url.searchParams.get('redirect') : null;
    })
    .toBe(expectedRedirect);
}

async function waitForAuthHydration(page: Page) {
  // AuthPage 是 client:load 岛：React 接管前 fill 会被首次渲染清空
  // （表现为提交时报「请填写邮箱和密码」）。等 React 在面板上挂 fiber 即可。
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('#auth-panel-password');
      return !!panel && Object.keys(panel).some((key) => key.startsWith('__reactFiber$'));
    },
    { timeout: 20_000 },
  );
}

async function signInWithPassword(page: Page, email = READER.email, password = 'secret') {
  // 限定在密码登录面板内：验证码面板的「邮箱地址」输入与 tabpanel 的可访问名称
  // 都会让全页 getByLabel 变成 strict-mode 冲突。
  const panel = page.locator('#auth-panel-password');
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await waitForAuthHydration(page);
  await panel.locator('#邮箱').fill(email);
  await panel.locator('#密码').fill(password);
  await expect(panel.locator('#邮箱')).toHaveValue(email);
  await panel.locator('button[type="submit"]').click();
}

test.describe('R5 · 文章页稳定锚点与登录入口', () => {
  test('互动区 / 评论区锚点 SSR 直出，游客登录入口带文章位置', async ({ page }, testInfo) => {
    const html = await (await page.request.get(POST_URL)).text();
    expect(html, '互动区锚点必须 SSR 直出').toContain('id="post-actions"');
    expect(html, '评论区锚点必须 SSR 直出').toContain('id="comments"');

    await mockBrowserData(page);
    await openPost(page, themeOf(testInfo.project.name));

    // 评论区登录入口：文章路径 + #comments，且锚点经过受控白名单。
    await waitForCommentsHydration(page);
    const commentLogin = page.locator('#comments a[data-login-return="comments"]');
    await expect(commentLogin).toBeVisible({ timeout: 20_000 });
    await expect(commentLogin).toHaveAttribute(
      'href',
      `/login?redirect=${encodeURIComponent(COMMENT_REDIRECT)}`,
    );

    // 互动区登录入口：点击点赞后出现，锚点是 #post-actions。
    await page.locator('#post-actions button[aria-label="点赞"]').click();
    const actionsLogin = page.locator('#post-actions').getByRole('link', { name: '登录', exact: true });
    await expect(actionsLogin).toHaveAttribute(
      'href',
      `/login?redirect=${encodeURIComponent(ACTIONS_REDIRECT)}`,
    );
  });
});

test.describe('R5 · 登录后回到原位置', () => {
  test('从评论区登录后回到同一篇文章的 #comments，且不自动重放写操作', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo.project.name), '登录写操作回归只在桌面端验证，移动端由锚点用例覆盖');

    const writes = watchWrites(page);
    await mockBrowserData(page);
    await mockAuth(page, 'reader');
    await openPost(page, themeOf(testInfo.project.name));

    await waitForCommentsHydration(page);
    await page.locator('#comments a[data-login-return="comments"]').click();
    await expectLoginPageWithRedirect(page, COMMENT_REDIRECT);

    await signInWithPassword(page);
    await page.waitForURL(
      (url) => url.pathname === POST_URL && decodeURIComponent(url.hash) === '#comments',
      { timeout: 30_000 },
    );

    // 只定位：评论区进入视口（给固定页头留出空间），不需要也没触发任何写操作。
    await expect
      .poll(async () => {
        const top = await page.evaluate(() => {
          const target = document.getElementById('comments');
          return target ? target.getBoundingClientRect().top : null;
        });
        return typeof top === 'number' && top >= -200 && top <= 400;
      })
      .toBe(true);

    // 评论框可用且为空 —— 登录前写了一半的内容不会被自动提交。
    const textarea = page.locator('#comments textarea#comment-content');
    await expect(textarea).toBeVisible({ timeout: 20_000 });
    await expect(textarea).toHaveValue('');

    await page.waitForTimeout(1200);
    expect(writes, '回跳后绝不能自动重放评论/点赞/收藏等写操作').toEqual([]);
  });

  test('从收藏入口登录后回到 #post-actions', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo.project.name), '桌面端验证互动条回跳，移动端由锚点用例覆盖');

    const writes = watchWrites(page);
    await mockBrowserData(page);
    await mockAuth(page, 'reader');
    await openPost(page, themeOf(testInfo.project.name));

    await page.locator('#post-actions button[aria-label="收藏"]').click();
    await page.locator('#post-actions').getByRole('link', { name: '登录', exact: true }).click();
    await expectLoginPageWithRedirect(page, ACTIONS_REDIRECT);

    await signInWithPassword(page);
    await page.waitForURL(
      (url) => url.pathname === POST_URL && decodeURIComponent(url.hash) === '#post-actions',
      { timeout: 30_000 },
    );

    await expect
      .poll(async () => {
        const top = await page.evaluate(() => {
          const target = document.getElementById('post-actions');
          return target ? target.getBoundingClientRect().top : null;
        });
        return typeof top === 'number' && top >= -200 && top <= 400;
      })
      .toBe(true);

    await page.waitForTimeout(1200);
    expect(writes, '回跳后不得自动重放点赞/收藏').toEqual([]);
  });

  test('直接访问 /login（无 redirect）登录后回默认落点 /', async ({ page }) => {
    await mockBrowserData(page);
    await mockAuth(page, 'reader');

    await page.goto('/login', { waitUntil: 'domcontentloaded' });
    await signInWithPassword(page);
    await page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 });
    expect(page.url()).not.toContain('redirect=');
  });

  test('开放重定向参数一律被拒绝并落回 /', async ({ page }) => {
    await mockBrowserData(page);
    await mockAuth(page, 'reader');

    const attacks = [
      'https://evil.com/phish',
      '//evil.com',
      '/\\evil.com',
      'javascript:alert(1)',
      '/login?redirect=%2Fposts%2Ffoo',
      '/register',
    ];

    await page.goto('/login', { waitUntil: 'domcontentloaded' });
    const origin = new URL(page.url()).origin;

    for (const attack of attacks) {
      await page.goto(`/login?redirect=${encodeURIComponent(attack)}`, { waitUntil: 'domcontentloaded' });
      await signInWithPassword(page);
      // 若浏览器被送去外站，这个等待会超时 —— 正是我们要的失败。
      await page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 });
      expect(new URL(page.url()).origin, `开放重定向到外站：${attack}`).toBe(origin);
    }
  });

  test('管理员带 redirect 仍先走 TOTP 二次认证，不进入文章', async ({ page }) => {
    await mockBrowserData(page);
    await mockAuth(page, 'admin');
    await mockAdminTotp(page);

    await page.goto(`/login?redirect=${encodeURIComponent(COMMENT_REDIRECT)}`, {
      waitUntil: 'domcontentloaded',
    });
    await signInWithPassword(page);

    // TOTP 门禁出现即证明没有把管理员直接送去文章/后台。
    await expect(page.getByText('首次进入需绑定身份验证器（TOTP）')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1200);
    expect(new URL(page.url()).pathname).toBe('/login');
  });
});
