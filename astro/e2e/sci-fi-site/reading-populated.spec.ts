/**
 * Task D · 阅读详情验收（SSR + 真实浏览器，使用有数据的夹具）。
 *
 * 与 `reading-detail.spec.ts` 的区别：
 * - 那边 PB 不可达，只能稳定覆盖「文章不存在」；本文件用 8199 的只读 Node PB
 *   夹具让 SSR 真的取到已发布文章，因此能验证正文、作者名片、目录、评论、
 *   互动与「草稿 / 不存在的标签」的真实 404。
 * - 浏览器侧数据面（settings / public_comments / posts / tags / post_tags）
 *   复用 e2e fixtures 的 route mock 思路，但用本文件的夹具数据；
 *   `/api/realtime` 不拦，交给 8199 夹具真实维持 SSE，避免 SDK 断线重连噪音。
 *
 * B16 契约：作者名片随 posts 查询返回（`pb_hooks/public_author.pb.js` 在
 * `expand=author` 时补 `expand.author`），页面**不再**在 SSR 或水合后再请求
 * `/api/public/authors/:id`。夹具因此模拟这个 hook（只补 id/name/avatar），
 * 并暴露 `/__control` 的 `mergeAuthorCard` / `authorExists` / `publicAuthorStatus`
 * 三个开关，用来覆盖「hook 未补作者」时名片固定占位、正文不受影响的降级路径。
 *
 * 运行：
 *   cd astro
 *   ALLOW_LOCALHOST_SITE=1 PUBLIC_POCKETBASE_URL=http://127.0.0.1:8199 npm run build
 *   npx playwright test --config e2e/sci-fi-site/playwright.reading-populated.config.ts
 */
import { test, expect, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  collectErrors,
  expectNoHorizontalOverflow,
  installStorage,
  isMobileProject,
  openRoute,
  scrollThrough,
  themeOf,
  unexpectedConsoleErrors,
  type ErrorBucket,
} from './fixtures';

interface FixtureComment {
  id: string;
  post_id: string;
  author_name: string;
  content: string;
  parent_id: string | null;
  status: 'pending' | 'approved' | 'spam';
  created: string;
  updated: string;
  likes?: number;
  edited?: boolean;
  edited_at?: string;
  deleted?: boolean;
  author_level?: number;
  is_ai?: boolean;
}

interface FixturePost {
  id: string;
  title: string;
  slug: string;
  excerpt: string;
  content: string;
  status: string;
  published_at: string;
  views: number;
  likes: number;
  author: string;
  expand: unknown;
}

interface FixtureDataset {
  author: { id: string; name: string; avatar: string };
  publishedPost: FixturePost;
  draftPost: { slug: string; title: string; content: string; status: string };
  tag: { id: string; name: string; slug: string; description: string };
  missingTagSlug: string;
  comments: FixtureComment[];
  settings: Array<{ key: string; value: unknown }>;
}

const DATASET: FixtureDataset = JSON.parse(
  readFileSync(fileURLToPath(new URL('./reading-populated-dataset.json', import.meta.url)), 'utf8'),
);

const PB_BASE = 'http://127.0.0.1:8199';
const BASE_URL = `http://127.0.0.1:${process.env.READING_E2E_PORT ?? 4338}`;
const SHOTS = fileURLToPath(new URL('../../../tmp/task-reading-browser/shots/', import.meta.url));
mkdirSync(SHOTS, { recursive: true });

const POST_URL = `/posts/${DATASET.publishedPost.slug}`;
const DRAFT_URL = `/posts/${DATASET.draftPost.slug}`;
const AUTHOR = DATASET.author;

/**
 * B16 场景专用详情 URL：`<slug>--<variant>-<project>`。
 *
 * SSR 进程内 `cachedFetchJson` 会按完整 PB URL 缓存 30s；同一 slug 的第二次访问
 * 可能直接复用上次响应，把「SSR 真的取过数 / hook 真的补了名片」的证据吞掉。
 * 夹具把这个别名映射回同一条已发布记录，其它断言（标题/正文）完全不变。
 */
function postUrlFor(project: string, variant: 'author-card' | 'degraded'): string {
  return `/posts/${DATASET.publishedPost.slug}--${variant}-${project}`;
}

/** 每个用例后恢复夹具默认作者状态，避免失败用例把开关泄漏给后续用例。 */
test.afterEach(async ({ request }) => {
  try {
    await request.post(`${PB_BASE}/__control`, {
      data: { mergeAuthorCard: true, authorExists: true, publicAuthorStatus: 200 },
    });
  } catch {
    // 夹具进程已退出（例如配置启动失败）：没有可清理的状态。
  }
});

/** 目录 href → 目标标题定位器。稳定 slug 可能以数字/中文开头，
 * 不能直接拼 `#11-观测窗口` 这样的 CSS id 选择器，用 [id="…"] 最稳。 */
function headingLocator(page: Page, hash: string) {
  return page.locator(`[id="${hash.replace(/^#/, '')}"]`);
}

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

/* ------------------------------------------------------------------ */
/* 夹具控制 / 请求日志 / 作者名片布局                                    */
/* ------------------------------------------------------------------ */

interface FixtureRequestLog {
  count: number;
  requests: Array<{ url: string; referer: string; ua: string }>;
  unmatched: Array<{ url: string; referer: string; ua?: string }>;
  injected: unknown[];
}

/** 读夹具请求日志；`since` 只取基线之后的新请求，避免跨用例/跨套件累计。 */
async function readFixtureLog(request: APIRequestContext, since?: number): Promise<FixtureRequestLog> {
  const suffix = typeof since === 'number' ? `?since=${since}` : '';
  const response = await request.get(`${PB_BASE}/__requests${suffix}`);
  expect(response.ok(), '夹具 /__requests 应可用').toBe(true);
  return (await response.json()) as FixtureRequestLog;
}

/** 只审计本验收进程（来源为本套件 origin 或 SSR）的请求。 */
function ourRequests(log: FixtureRequestLog) {
  return log.requests.filter((entry) => !entry.referer || entry.referer.startsWith(BASE_URL));
}

async function setFixtureControl(
  request: APIRequestContext,
  payload: Record<string, unknown>,
): Promise<void> {
  const response = await request.post(`${PB_BASE}/__control`, { data: payload });
  expect(response.ok(), '夹具 /__control 应可用').toBe(true);
}

/**
 * 在导航前注入 layout-shift 记录器：只收集「作者名片所在元信息行」内的位移。
 *
 * B16 的防 CLS 契约是名片第一天就占好 h-6 头像盒 + 5.5rem 名字槽，作者名到达
 * （或永远缺席）都不能推动日期 / 阅读时长 / 浏览数。这里按 shift source 是否落在
 * 名片父行里过滤，避免把页面其它区域的正常动画算到名片头上。
 */
async function installAuthorShiftRecorder(page: Page) {
  await page.addInitScript(() => {
    const bucket: Array<{ value: number; sources: string[] }> = [];
    (window as unknown as { __authorLayoutShifts: typeof bucket }).__authorLayoutShifts = bucket;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as Array<
          PerformanceEntry & {
            hadRecentInput?: boolean;
            value?: number;
            sources?: Array<{ node?: Node | null }>;
          }
        >) {
          if (entry.hadRecentInput) continue;
          const card = document.querySelector('[data-author-card]');
          const row = card?.parentElement ?? null;
          if (!row) continue;
          const hits = (entry.sources ?? []).filter((source) => {
            const node = source.node;
            return !!node && (node === row || row.contains(node));
          });
          if (hits.length === 0) continue;
          bucket.push({
            value: entry.value ?? 0,
            sources: hits.map((source) => {
              const node = source.node as Element;
              const attrs = ['data-author-name', 'data-author-avatar'].filter((name) =>
                node.hasAttribute?.(name),
              );
              return `${node.tagName?.toLowerCase() ?? 'node'}${attrs.length ? `[${attrs.join(',')}]` : ''}`;
            }),
          });
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {
      /* 老浏览器不支持 layout-shift：固定尺寸几何断言仍然覆盖同一风险。 */
    }
  });
}

interface AuthorCardMetrics {
  avatar: { width: number; height: number; text: string };
  nameSlot: { width: number; text: string };
  row: { scrollWidth: number; clientWidth: number };
  avatarImages: number;
}

async function authorCardMetrics(card: Locator): Promise<AuthorCardMetrics> {
  const avatar = card.locator('[data-author-avatar]');
  const nameSlot = card.locator('[data-author-name]');
  const avatarBox = await avatar.boundingBox();
  const nameBox = await nameSlot.boundingBox();
  const row = await card.evaluate((el) => {
    const parent = el.parentElement as HTMLElement;
    return { scrollWidth: parent.scrollWidth, clientWidth: parent.clientWidth };
  });
  return {
    avatar: {
      width: avatarBox?.width ?? -1,
      height: avatarBox?.height ?? -1,
      text: (await avatar.innerText()).trim(),
    },
    nameSlot: { width: nameBox?.width ?? -1, text: (await nameSlot.innerText()).trim() },
    row,
    avatarImages: await card.locator('[data-author-avatar-img]').count(),
  };
}

/**
 * 名片固定占位：头像盒 h-6=24px、名字槽 5.5rem=88px，空头像不渲染 img，
 * 整行不产生横向溢出（名字再长也只 truncate，不推挤日期 / 阅读时长 / 浏览数）。
 */
function expectFixedAuthorCard(metrics: AuthorCardMetrics, expectedName: string) {
  expect(Math.abs(metrics.avatar.width - 24), `头像盒宽度应固定 24px，实际 ${metrics.avatar.width}`)
    .toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.avatar.height - 24), `头像盒高度应固定 24px，实际 ${metrics.avatar.height}`)
    .toBeLessThanOrEqual(1);
  expect(Math.abs(metrics.nameSlot.width - 88), `名字槽应固定 88px，实际 ${metrics.nameSlot.width}`)
    .toBeLessThanOrEqual(1);
  expect(metrics.avatarImages, '空头像不得渲染 <img>（占位尺寸必须固定）').toBe(0);
  expect(metrics.nameSlot.text, '名字槽内容').toBe(expectedName);
  expect(
    metrics.row.scrollWidth,
    `作者元信息行横向溢出 scrollWidth=${metrics.row.scrollWidth} > clientWidth=${metrics.row.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.row.clientWidth + 1);
}

/** public_comments 是视图：生产 SQL 已限定 status="approved" AND deleted=false。 */
const APPROVED_COMMENTS = DATASET.comments
  .filter((comment) => comment.status === 'approved' && !comment.deleted)
  .sort((a, b) => b.created.localeCompare(a.created));

/**
 * 浏览器侧 PocketBase 数据面（只 mock JSON 集合接口）。
 *
 * 注意不 mock `/api/realtime`：该路径交给 8199 夹具维持 SSE，否则 EventSource
 * 会因 route.fulfill 立即断流而反复重连，把 SDK 的 subscribe 失败噪音写进
 * console.error，掩盖真正的缺陷。
 */
async function mockReadingBrowserApis(page: Page) {
  await page.route(/\/api\/collections\/settings\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody(DATASET.settings, 500)));

  await page.route(/\/api\/collections\/public_comments\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody(APPROVED_COMMENTS, 20)));

  await page.route(/\/api\/collections\/posts\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([DATASET.publishedPost], 12)));

  await page.route(/\/api\/collections\/tags\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([DATASET.tag], 1)));

  await page.route(/\/api\/collections\/post_tags\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([
      { id: 'post_tag-e2e-fixture', post_id: DATASET.publishedPost.id, tag_id: DATASET.tag.id },
    ], 500)));
}

async function openPublished(page: Page, theme: 'light' | 'dark', path: string = POST_URL) {
  const response = await openRoute(page, theme, path);
  expect(response?.status(), '已发布详情页 SSR 应返回 200，而不是软 404').toBe(200);
  await expect(page.locator('header.post-hero h1')).toBeVisible();
  return response;
}

function expectCleanErrors(errors: ErrorBucket, tag: string, allow: RegExp[] = []) {
  expect(errors.pageErrors, `${tag} 出现 pageerror`).toEqual([]);
  const unexpected = unexpectedConsoleErrors(errors).filter((text) => !allow.some((re) => re.test(text)));
  expect(unexpected, `${tag} 出现非预期 console.error: ${unexpected.join(' | ')}`).toEqual([]);
}

test('@reading-populated R1 已发布正文与作者名片来自同一次 SSR 取数', async ({ page, request }, testInfo) => {
  const errors = collectErrors(page);
  const browserAuthorRequests: string[] = [];
  page.on('request', (req) => {
    if (/\/api\/public\/authors\//.test(req.url())) browserAuthorRequests.push(req.url());
  });
  await installAuthorShiftRecorder(page);
  await mockReadingBrowserApis(page);
  const project = testInfo.project.name;
  const postUrl = postUrlFor(project, 'author-card');

  // 基线之后只看本用例新增的夹具请求：同一夹具进程跨项目复用，日志会累计。
  const baseline = await readFixtureLog(request);

  const response = await openPublished(page, themeOf(project), postUrl);
  expect(response?.status(), '已发布详情页 SSR 应返回 200，而不是软 404').toBe(200);

  // 新契约：hook 在同一次 posts 响应里补 expand.author，SSR 首份 HTML
  // 就必须是 ready 名片；而不是先渲染占位、等水合后打 /api/public/authors。
  const html = await response!.text();
  expect(html, 'SSR 首份 HTML 必须已由 hook 补出 ready 名片').toContain('data-author-state="ready"');
  // 只认名片名字槽里的作者名：页面 <title> 也含「胡巴」，用裸字符串会假阳性。
  expect(html, 'SSR 首份 HTML 的名字槽必须已含作者名（不依赖公开作者回退）').toMatch(
    /data-author-name="[^"]*"[^>]*>胡巴</,
  );

  const hero = page.locator('header.post-hero');
  await expect(page.getByRole('heading', { level: 1, name: DATASET.publishedPost.title })).toBeVisible();
  await expect(hero.getByText(DATASET.publishedPost.excerpt, { exact: true })).toBeVisible();

  // 正文（已发布，非草稿）：真实 content 里的段落与 h2/h3 都渲染出来。
  const prose = page.locator('.reveal-content');
  await expect(prose).toBeVisible();
  await expect(prose.locator('p').first()).toContainText('SSR 在请求时真实取数并渲染');
  await expect(prose.locator('h2').filter({ hasText: '一、轨道与读数' })).toBeVisible();
  await expect(prose.locator('h3').filter({ hasText: '1.1 观测窗口' })).toBeVisible();
  await expect(prose).not.toContainText('DRAFT_BODY_SENTINEL');
  await expect(page.getByText('DRAFT_TITLE_SENTINEL')).toHaveCount(0);

  // 作者名片：名字来自 SSR；夹具 avatar='' → 固定 24×24 首字占位、无 img。
  const card = hero.locator('[data-author-card]');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-author-state', 'ready');
  await expect(hero.getByText(AUTHOR.name, { exact: true })).toBeVisible();
  const firstPaintMetrics = await authorCardMetrics(card);
  expectFixedAuthorCard(firstPaintMetrics, AUTHOR.name);
  expect(firstPaintMetrics.avatar.text, '空头像应渲染作者名首字占位').toBe(AUTHOR.name.charAt(0));

  await expect(hero.locator('time')).toContainText('2026年11月1日');
  await expect(hero.getByText(/\d+ 分钟阅读/)).toBeVisible();
  await expect(hero.getByText(`${DATASET.publishedPost.views} 次浏览`)).toBeVisible();

  const actions = page.getByRole('button', { name: '收藏', exact: true }).locator('xpath=..');
  await expect(actions.getByRole('button', { name: '点赞', exact: true })).toHaveText(
    String(DATASET.publishedPost.likes),
  );
  await expect(page.getByRole('button', { name: '收藏', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制链接' })).toBeVisible();

  await expectNoHorizontalOverflow(page, 'R1 已发布详情');
  await scrollThrough(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  // 给 client:visible 岛留出真实水合时间：水合后名片既不能变形，也不能补请求。
  await page.waitForTimeout(600);

  await expect(card).toHaveAttribute('data-author-state', 'ready');
  const hydratedMetrics = await authorCardMetrics(card);
  expectFixedAuthorCard(hydratedMetrics, AUTHOR.name);
  expect(
    {
      avatar: { width: hydratedMetrics.avatar.width, height: hydratedMetrics.avatar.height },
      nameSlot: { width: hydratedMetrics.nameSlot.width },
      avatarImages: hydratedMetrics.avatarImages,
    },
    '水合前后名片几何必须一致（固定占位，无 CLS）',
  ).toEqual({
    avatar: { width: firstPaintMetrics.avatar.width, height: firstPaintMetrics.avatar.height },
    nameSlot: { width: firstPaintMetrics.nameSlot.width },
    avatarImages: firstPaintMetrics.avatarImages,
  });
  const shifts = await page.evaluate(
    () => (window as unknown as { __authorLayoutShifts?: unknown[] }).__authorLayoutShifts ?? [],
  );
  expect(shifts, `作者名片元信息行出现 layout shift：${JSON.stringify(shifts)}`).toEqual([]);

  // 证据链：SSR 真的按 slug+published 过滤取数，并显式请求 expand=author；
  // B16 后 SSR 与浏览器都不得再请求 /api/public/authors/:id。
  const log = await readFixtureLog(request, baseline.count);
  const ours = ourRequests(log);
  const urls = ours.map((entry) => entry.url);
  expect(
    urls.some(
      (url) =>
        url.startsWith('/api/collections/posts/records') &&
        url.includes('status%3D%22published%22') &&
        url.includes('expand=author'),
    ),
    `SSR 未按 published + expand=author 取数：${urls.join(', ')}`,
  ).toBe(true);
  const fixtureAuthorRequests = ours.filter((entry) => entry.url.startsWith('/api/public/authors/'));
  expect(
    fixtureAuthorRequests,
    `B16 后不应再请求 /api/public/authors：${JSON.stringify(fixtureAuthorRequests)}`,
  ).toEqual([]);
  expect(browserAuthorRequests, '浏览器侧同样不得回退请求 /api/public/authors').toEqual([]);

  // 只审计本验收进程的请求。仓库里同时有别的 agent 在跑 4329 端口的页面，
  // 它们的浏览器会连到共享的 8199 夹具（实测 referer=http://127.0.0.1:4329/），
  // 属于外部噪声，不是本套件的数据泄漏或静默 404。
  const ourUnmatched = log.unmatched.filter(
    (entry) => !entry.referer || entry.referer.startsWith(BASE_URL),
  );
  expect(
    ourUnmatched,
    `夹具出现本套件未覆盖的请求：${JSON.stringify(ourUnmatched)}（外部请求：${JSON.stringify(
      log.unmatched.length - ourUnmatched.length,
    )} 条）`,
  ).toEqual([]);

  await page.screenshot({
    path: join(SHOTS, `reading-${project}.png`),
    fullPage: true,
    animations: 'disabled',
  });

  expectCleanErrors(errors, 'R1 已发布详情');
});

test('@reading-populated R2 目录：桌面侧栏/移动端展开 + 锚点跳转，无横向溢出', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockReadingBrowserApis(page);
  const project = testInfo.project.name;
  const mobile = isMobileProject(project);
  await openPublished(page, themeOf(project));

  const headingTexts = ['一、轨道与读数', '1.1 观测窗口', '二、评论与互动', '2.1 审核边界'];

  if (mobile) {
    // 移动端目录由 client:idle 水合后才从「桌面侧栏」切换为「目录」按钮。
    // 页面上有两份目录岛：移动端那份（lg:hidden）+ 桌面侧栏那份（hidden lg:block）。
    // 移动端水合后两者都会渲染同名按钮，只有移动端容器里的那个可见。
    const toggle = page.locator('button[aria-controls="toc-mobile-panel"]:visible');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const panel = page.locator('#toc-mobile-panel');
    await expect(panel).toBeVisible();
    for (const text of headingTexts) {
      const link = panel.getByRole('link', { name: text });
      await expect(link).toBeVisible();
      // R6：锚点是按标题内容生成的稳定 slug（中文可读），不再是 heading-N。
      await expect(link).toHaveAttribute('href', /^#[\p{L}\p{N}-]+$/u);
    }
    await expectNoHorizontalOverflow(page, 'R2 移动端目录展开');
    await page.screenshot({
      path: join(SHOTS, `toc-open-${project}.png`),
      animations: 'disabled',
    });

    const link = panel.getByRole('link', { name: '1.1 观测窗口' });
    const target = await link.getAttribute('href');
    expect(target).toBeTruthy();
    await expect(headingLocator(page, target!)).toHaveCount(1);
    await expect(headingLocator(page, target!)).toHaveText('1.1 观测窗口');

    // 从页面顶部开始，确保点击前目标标题不在视口内，下面的「进入视口」才有意义。
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(headingLocator(page, target!)).not.toBeInViewport();

    await link.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // R6：点击目录要同步地址栏 hash（复制/刷新/后退都回到同一章节）。
    await expect
      .poll(() => decodeURIComponent(new URL(page.url()).hash))
      .toBe(target);

    // 竞态回归（task-reading-browser-report.md §7.1）：旧实现在同一 handler 里
    // 先 scrollIntoView({behavior:'smooth'}) 再 setMobileOpen(false)，面板收起
    // 卸载被点击的链接会取消平滑滚动，页面停在顶部。现在应当等面板收起后再滚动，
    // 因此这里恢复强断言：目标标题必须真的进入视口。
    await expect(headingLocator(page, target!)).toBeInViewport();
  } else {
    const aside = page.locator('aside').filter({ hasText: 'Contents / 目录' });
    await expect(aside).toBeVisible();
    for (const text of headingTexts) {
      await expect(aside.getByRole('link', { name: text })).toBeVisible();
    }
    const link = aside.getByRole('link', { name: '二、评论与互动' });
    const target = await link.getAttribute('href');
    expect(target).toBeTruthy();
    await link.click();
    await expect(headingLocator(page, target!)).toBeInViewport();
    // R6：桌面目录点击同样要更新地址栏 hash。
    await expect
      .poll(() => decodeURIComponent(new URL(page.url()).hash))
      .toBe(target);
    await expectNoHorizontalOverflow(page, 'R2 桌面目录');
    await page.screenshot({
      path: join(SHOTS, `toc-${project}.png`),
      fullPage: true,
      animations: 'disabled',
    });
  }

  expectCleanErrors(errors, 'R2 目录');
});

test('@reading-populated R3 评论只展示 approved + 表单/互动加载', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockReadingBrowserApis(page);
  const project = testInfo.project.name;
  await openPublished(page, themeOf(project));

  const comments = page
    .getByRole('heading', { name: '评论区' })
    .locator('xpath=ancestor::section[1]');
  await comments.scrollIntoViewIfNeeded();

  // approved 主评论 + approved 嵌套回复 = 2 条；pending / 已删除不得出现。
  await expect(comments.getByText('2 条评论', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(comments.getByText(/APPROVED_ROOT/)).toBeVisible();
  await expect(comments.getByText(/APPROVED_REPLY/)).toBeVisible();
  await expect(comments.getByText(/PENDING_SENTINEL/)).toHaveCount(0);
  await expect(comments.getByText(/DELETED_SENTINEL/)).toHaveCount(0);
  await expect(comments.locator('article')).toHaveCount(2);

  // 匿名访客的现行产品契约是登录提示，不展示昵称/邮箱表单。
  // 登录后的评论表单行为由 CommentForm / CommentSection 单测覆盖；
  // 这里验证登录入口可用，且公开评论不受登录提示影响。
  await expect(comments.getByRole('heading', { name: '登录后可评论' })).toBeVisible();
  // R5 契约：水合后登录入口带上「当前文章 + 评论区锚点」的回跳参数，
  // 读者登录后回到原评论位置（首帧裸 /login，水合后补 redirect）。
  const loginLink = comments.getByRole('link', { name: '去登录' });
  await expect(loginLink).toHaveAttribute('data-login-return', 'comments');
  await expect
    .poll(async () => {
      const href = await loginLink.getAttribute('href');
      return href ? new URL(href, BASE_URL).searchParams.get('redirect') : null;
    })
    .toBe(`${POST_URL}#comments`);
  await expect(comments.locator('#comment-content')).toHaveCount(0);

  // 点赞 / 收藏 / 分享：游客点击点赞只提示登录，不做本地 +1。
  const actions = page.getByRole('button', { name: '收藏', exact: true }).locator('xpath=..');
  const like = actions.getByRole('button', { name: '点赞', exact: true });
  await expect(like).toHaveText(String(DATASET.publishedPost.likes));
  await like.click();
  await expect(page.getByRole('alert')).toContainText('请先登录后再点赞或收藏');
  await expect(like).toHaveText(String(DATASET.publishedPost.likes));

  const copy = page.getByRole('button', { name: '复制链接' });
  await copy.click();
  await expect(page.getByRole('button', { name: '链接已复制' })).toBeVisible();

  await expectNoHorizontalOverflow(page, 'R3 评论区');
  await comments.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: join(SHOTS, `comments-${project}.png`),
    animations: 'disabled',
  });

  expectCleanErrors(errors, 'R3 评论区');
});

test('@reading-populated R4 草稿不可读：published 过滤返回真实 404', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockReadingBrowserApis(page);
  await installStorage(page, themeOf(testInfo.project.name));

  const response = await page.goto(DRAFT_URL, { waitUntil: 'domcontentloaded' });
  expect(response?.status(), '草稿 slug 不能被当成已发布文章').toBe(404);
  expect(response?.statusText()).toBe('Not Found');
  await expect(page.getByRole('heading', { name: '文章不存在' })).toBeVisible();
  await expect(page.getByText('DRAFT_TITLE_SENTINEL')).toHaveCount(0);
  await expect(page.getByText('DRAFT_BODY_SENTINEL')).toHaveCount(0);
  await expect(page.locator('.reveal-content')).toHaveCount(0);

  await page.screenshot({
    path: join(SHOTS, `draft-404-${testInfo.project.name}.png`),
    animations: 'disabled',
  });

  // 直接命中 404 文档本身，浏览器必然记录一条 404 资源错误；只放行这一条。
  expectCleanErrors(errors, 'R4 草稿 404', [/status of 404/]);
});

test('@reading-populated R5 标签不存在 404；存在的标签仍可读', async ({ page }, testInfo) => {
  const errors = collectErrors(page);
  await mockReadingBrowserApis(page);
  const theme = themeOf(testInfo.project.name);
  await installStorage(page, theme);

  const missing = await page.goto(`/tags/${DATASET.missingTagSlug}`, { waitUntil: 'domcontentloaded' });
  expect(missing?.status(), '不存在的标签应返回真实 404').toBe(404);
  await expect(page.getByText('标签不存在', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: '返回标签列表' })).toBeVisible();
  await page.screenshot({
    path: join(SHOTS, `tag-404-${testInfo.project.name}.png`),
    animations: 'disabled',
  });

  // 同一轮里存在的标签必须是 200 且能加载文章，证明 404 不是「环境全挂」。
  const known = await page.goto(`/tags/${DATASET.tag.slug}`, { waitUntil: 'domcontentloaded' });
  expect(known?.status(), '存在的标签应返回 200').toBe(200);
  await expect(page.getByRole('heading', { name: DATASET.tag.name, exact: true })).toBeVisible();
  await page.locator('#tag-posts-title').scrollIntoViewIfNeeded();
  await expect(
    page.getByRole('link', { name: `阅读文章：${DATASET.publishedPost.title}` }),
  ).toBeVisible({ timeout: 20_000 });

  expectCleanErrors(errors, 'R5 标签', [/status of 404/]);
});

/**
 * 迁移自主套件 `reading-detail.spec.ts` 的「文章不存在 → 404」用例。
 *
 * 主配置没有 PocketBase，详情页只能区分「取数故障（503）」；把 404 断言留在
 * 那里等于要求后端故障伪装成记录不存在。这里用**真实 PB 夹具**制造「后端可达
 * 且明确没有该记录」的条件，404 才是准确语义；主套件则断言 503。
 */
test('@reading-populated R7 不存在的 slug：真实 PB 夹具返回明确空记录 → 404', async ({ page, request }, testInfo) => {
  const errors = collectErrors(page);
  await mockReadingBrowserApis(page);
  await installStorage(page, themeOf(testInfo.project.name));

  const response = await page.goto('/posts/this-post-does-not-exist', { waitUntil: 'domcontentloaded' });
  expect(response?.status(), '后端可达 + 记录不存在应返回 404（不是 503）').toBe(404);
  expect(response?.statusText(), '404 应带标准状态文本而不是 404 OK').toBe('Not Found');

  await expect(page.locator('main#main-content')).toBeVisible();
  await expect(page.getByRole('heading', { name: '文章不存在' })).toBeVisible();
  await expect(page.getByText('该文章可能已被删除，或链接中的 slug 有误。')).toBeVisible();
  // 后端故障文案不得出现（证明 404 不是由 503 分支冒充）。
  await expect(page.getByRole('heading', { name: '文章加载暂时不可用' })).toHaveCount(0);

  const backLinks = page.getByRole('link', { name: '返回文章列表' });
  expect(await backLinks.count(), '404 应提供返回入口').toBeGreaterThanOrEqual(1);
  await expect(backLinks.first()).toBeVisible();

  // 404 分支不应渲染评论表单或正文容器。
  await expect(page.locator('textarea#comment-content')).toHaveCount(0);
  await expect(page.locator('.reveal-content')).toHaveCount(0);

  // 证据链：SSR 真的按 slug 查询过夹具，夹具返回空列表后才 404（不是未取数）。
  const log = await (await request.get(`${PB_BASE}/__requests`)).json();
  const postQueries: string[] = log.requests
    .map((entry: { url: string }) => entry.url)
    .filter((url: string) => url.startsWith('/api/collections/posts/records'));
  expect(
    postQueries.some((url) => url.includes('slug%3D%22this-post-does-not-exist%22')),
    `SSR 未真实查询不存在的 slug：${postQueries.join(', ')}`,
  ).toBe(true);

  // 直接命中 404 文档本身，浏览器必然记录一条 404 资源错误；只放行这一条。
  expectCleanErrors(errors, 'R7 不存在 slug 404', [/status of 404/]);
});

/**
 * 夹具契约（B16 第 1 条）：posts 响应必须像生产 hook 一样补 `expand.author`，
 * 且字段白名单只有 id/name/avatar；作者记录不存在时保持为空。
 *
 * 这里直接读夹具 JSON（不经过页面），避免「页面恰好从别处拿到名字」掩盖契约。
 */
test('@reading-populated R8 夹具契约：posts + expand=author 只补白名单名片', async ({ request }) => {
  const filter = encodeURIComponent(`slug="${DATASET.publishedPost.slug}" && status="published"`);
  const detailUrl = `${PB_BASE}/api/collections/posts/records?filter=${filter}&expand=author`;

  const detail = await (await request.get(detailUrl)).json();
  const card = detail.items?.[0]?.expand?.author;
  expect(card, '已发布文章应带 hook 补出的 expand.author').toBeTruthy();
  expect(card).toEqual({ id: AUTHOR.id, name: AUTHOR.name, avatar: AUTHOR.avatar });
  expect(Object.keys(card).sort(), '名片字段必须严格白名单').toEqual(['avatar', 'id', 'name']);
  expect(JSON.stringify(card), '名片不得泄露 email/role/level/username').not.toMatch(
    /email|role|level|username/i,
  );

  // 列表路径同契约；草稿即使被夹具的宽松列表返回，也不能拿到作者名片。
  const list = await (
    await request.get(`${PB_BASE}/api/collections/posts/records?expand=author&perPage=500`)
  ).json();
  const published = list.items?.find(
    (item: { slug: string; expand?: { author?: unknown } }) =>
      item.slug === DATASET.publishedPost.slug,
  );
  const draft = list.items?.find(
    (item: { slug: string; expand?: { author?: unknown } }) => item.slug === DATASET.draftPost.slug,
  );
  expect(published?.expand?.author, '列表里的已发布文章同样补名片').toEqual({
    id: AUTHOR.id,
    name: AUTHOR.name,
    avatar: AUTHOR.avatar,
  });
  expect(draft?.expand ?? null, '草稿不得获得作者名片').toBeNull();

  // 作者记录不存在（hook 查不到 users 记录）时静默跳过，不能返回半张名片。
  await setFixtureControl(request, { authorExists: false });
  try {
    const missing = await (await request.get(detailUrl)).json();
    expect(missing.items?.[0]?.expand ?? null, '作者不存在时 expand 应为空').toBeNull();
  } finally {
    await setFixtureControl(request, { authorExists: true });
  }
});

/**
 * 降级覆盖（B16 第 3 条）：hook 没补作者、水合后的公开作者回退也不可用时，
 * 名片只能停在固定尺寸占位里；正文与元信息必须照常可读，且不产生布局位移。
 *
 * 若只关掉 hook 而保留回退，名片最终会显示名字，就测不到「回退失败不影响正文」
 * 的原缺口，因此这里把回退也注入 503。
 */
test('@reading-populated R9 hook 未补作者 + 回退不可用：名片固定占位，正文仍可见', async ({
  page,
  request,
}, testInfo) => {
  const errors = collectErrors(page);
  const browserAuthorRequests: string[] = [];
  page.on('request', (req) => {
    if (/\/api\/public\/authors\//.test(req.url())) browserAuthorRequests.push(req.url());
  });
  await setFixtureControl(request, { mergeAuthorCard: false, publicAuthorStatus: 503 });
  await mockReadingBrowserApis(page);
  const project = testInfo.project.name;
  // 独立别名：避开 R1 已缓存的正常响应，确保本次 SSR 真的看到「hook 未补」。
  const postUrl = postUrlFor(project, 'degraded');

  const response = await openPublished(page, themeOf(project), postUrl);
  expect(response?.status(), 'hook 未补作者 / 回退失败都不能影响正文状态码').toBe(200);

  const html = await response!.text();
  expect(html, 'hook 未补时 SSR 名片必须是 loading 占位').toContain('data-author-state="loading"');
  expect(html, 'hook 未补时 SSR 首帧不得是 ready 名片').not.toContain('data-author-state="ready"');

  const prose = page.locator('.reveal-content');
  await expect(prose).toBeVisible();
  await expect(prose.locator('p').first()).toContainText('SSR 在请求时真实取数并渲染');
  await expect(page.locator('header.post-hero h1')).toBeVisible();
  await expect(page.locator('header.post-hero time')).toContainText('2026年11月1日');

  const card = page.locator('header.post-hero [data-author-card]');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-author-state', 'unavailable', { timeout: 20_000 });
  const metrics = await authorCardMetrics(card);
  expectFixedAuthorCard(metrics, '—');
  expect(metrics.avatar.text, '回退失败后头像盒仍保留固定占位').toBe('—');

  expect(
    browserAuthorRequests,
    `水合后应只按设计回退请求一次公开作者接口：${JSON.stringify(browserAuthorRequests)}`,
  ).toHaveLength(1);
  expect(browserAuthorRequests[0]).toBe(`${PB_BASE}/api/public/authors/${AUTHOR.id}`);

  await expectNoHorizontalOverflow(page, 'R9 名片降级');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: join(SHOTS, `author-card-unavailable-${testInfo.project.name}.png`),
    fullPage: true,
    animations: 'disabled',
  });

  // 回退请求返回 503 是本次刻意注入，只放行这一条网络错误。
  expectCleanErrors(errors, 'R9 名片降级', [/status of 503/]);
});

test.describe('@reading-populated R6 320px 窄屏', () => {
  test.use({ viewport: { width: 320, height: 900 } });

  test('R6 阅读页与移动端目录在 320px 无横向溢出', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile-light', '320px 只在 mobile-light 采样一次');
    const errors = collectErrors(page);
    await mockReadingBrowserApis(page);
    await openPublished(page, themeOf(testInfo.project.name));

    // 页面上有两份目录岛：移动端那份（lg:hidden）+ 桌面侧栏那份（hidden lg:block）。
    // 移动端水合后两者都会渲染同名按钮，只有移动端容器里的那个可见。
    const toggle = page.locator('button[aria-controls="toc-mobile-panel"]:visible');
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(page.locator('#toc-mobile-panel')).toBeVisible();
    await expectNoHorizontalOverflow(page, 'R6 320px 移动目录');
    await page.screenshot({
      path: join(SHOTS, 'reading-320-mobile-light.png'),
      animations: 'disabled',
    });

    expectCleanErrors(errors, 'R6 320px');
  });
});
