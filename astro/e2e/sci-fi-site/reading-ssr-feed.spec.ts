/**
 * R2 · 服务端直出「URL 当前页」文章，水合复用同一批数据（回归：`/posts/?page=N`
 * 首屏只有骨架，水合后再向 PocketBase 请求一遍；无 JS 时看不到任何文章链接）。
 *
 * 验收口径（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R2 +
 * `.superpowers/sdd/briefs/R2-brief.md`）：
 *   1. 无 JS 直接访问 `/posts/?page=2`：**首份 HTML** 即含第 2 页文章的标题、真实
 *      `<a href="/posts/<slug>">` 链接与可用的翻页 `href`，且不含草稿、不含第 1 页文章；
 *   2. 有 JS 访问 `/posts/?page=2`：水合后**零**重复请求同一页数据；
 *   3. 只有用户主动翻页才发客户端列表请求，并同步 URL 与内容；
 *   4. 非法页码（`abc` / `0` / 负数 / 空串）收敛到第 1 页；
 *   5. 越界页码（`99`）明确区分展示，并给出回到第 1 页的链接；
 *   6. 列表取数故障时返回 HTTP `503` + 可见错误与重试入口（不是 200 空列表）。
 *
 * 为什么不是「字符串扫描源文件」：
 * - 断言对象是**真实浏览器拿到的响应字节**（`response.text()`，JS 关闭时 DOM 即首份
 *   HTML）与**真实 DOM**（文章链接、分页导航的可访问角色）；
 * - 「不重复请求」「翻页才请求」用 Playwright 的 `page.on('request')` 监听真实网络请求，
 *   并与夹具 `/__requests` 的 SSR 侧请求日志交叉核对；
 * - 数据来自 8197 的只读 Node PocketBase 夹具（25 篇已发布 + 1 篇草稿），SSR 取数是
 *   真实 HTTP：夹具只有在 filter 含 `status="published"` 时才隐藏草稿，因此「漏掉公开
 *   过滤」会直接让草稿出现在断言里。
 *
 * 设计约束：只看用户可见的 DOM 行为契约，不预设 `InitialPostFeed` 的内部字段
 * （不检查 queryKey / props / 组件实现）。实现者只需要满足下面这些可观察契约：
 *   - `/posts/` 独立列表页的翻页是真实 `<a href="?page=N">`，放在带
 *     `aria-label="文章分页"` 的 `<nav>` 里（既有约定，保持即可）；
 *   - 越界页在 `main` 内渲染 `role="alert"`（或 `role="status"`）提示，文案含
 *     「越界 / 超出 / 不存在 / 没有 / 无效」之一，并在该提示内给出第 1 页链接；
 *   - 取数故障时整页 HTTP 503，错误区 `role="alert"`，含 `503 / 不可用 / 失败`
 *     之一与至少一个可点击的重试或返回入口；
 *   - 翻页点击由岛接管（不发整页导航），只发 1 次客户端列表请求并 `replaceState`
 *     同步 `?page=`。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.reading-ssr-feed.config.ts
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installStorage } from './fixtures';

/**
 * 本文件需要「真实分页数据」的 SSR 夹具。主套件（playwright.config.ts）把 SSR 的 PB
 * 指向不监听端口，只覆盖空数据/错误态；在那里跑本文件只会得到骨架。
 * 因此只有专属配置会在进程内设置 READING_SSR_FEED=1，主套件下整文件跳过。
 */
test.skip(
  process.env.READING_SSR_FEED !== '1',
  'R2 列表直出用例仅由 e2e/sci-fi-site/playwright.reading-ssr-feed.config.ts 运行（需要分页夹具）',
);

interface FeedPost {
  id: string;
  title: string;
  slug: string;
  excerpt: string;
  status: string;
  published_at: string;
}

interface FixtureDataset {
  draftPost: { title: string; slug: string; status: string };
  feedPosts: FeedPost[];
}

const DATASET: FixtureDataset = JSON.parse(
  readFileSync(fileURLToPath(new URL('./reading-populated-dataset.json', import.meta.url)), 'utf8'),
);

const PORT = Number(process.env.READING_SSR_FEED_PORT ?? 4342);
const PB_PORT = Number(process.env.READING_SSR_FEED_PB_PORT ?? 8197);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PB_BASE = `http://127.0.0.1:${PB_PORT}`;

/** 与 R2 brief 的真实口径一致：`/posts/` 每页 12 篇。 */
const PER_PAGE = 12;
const FEED = DATASET.feedPosts;
const PAGE_1 = FEED.slice(0, PER_PAGE);
const PAGE_2 = FEED.slice(PER_PAGE, PER_PAGE * 2);
const PAGE_3 = FEED.slice(PER_PAGE * 2);
const TOTAL_PAGES = Math.ceil(FEED.length / PER_PAGE);

/** 「越界 / 无数据 / 故障」三类状态必须彼此区分，这里只约束越界提示的用词范围。 */
const OUT_OF_RANGE_NOTICE = /越界|超出|不存在|没有|无效/;
const FAILURE_NOTICE = /503|不可用|失败/;

function slugsOf(posts: FeedPost[]): string[] {
  return posts.map((post) => post.slug).sort();
}

/**
 * 把页面上的 href 解析成「/posts/ 的第几页」。无法解析或不指向列表页时返回 null。
 * 既接受相对写法 `?page=3`，也接受绝对写法 `/posts/?page=3`；无 `page` 参数视为第 1 页。
 */
function pageFromHref(href: string): number | null {
  let url: URL;
  try {
    url = new URL(href, `${ORIGIN}/posts/?page=2`);
  } catch {
    return null;
  }
  if (url.origin !== ORIGIN) return null;
  if (url.pathname !== '/posts/' && url.pathname !== '/posts') return null;
  const raw = url.searchParams.get('page');
  if (raw === null) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 当前 DOM 里真实渲染出的文章链接（只统计夹具 feed 里的 slug，排除导航等噪声）。 */
async function renderedFeedSlugs(page: Page): Promise<string[]> {
  const hrefs = await page.$$eval('main a[href]', (anchors) =>
    anchors.map((anchor) => anchor.getAttribute('href') ?? ''),
  );
  const known = new Set(FEED.map((post) => post.slug));
  const slugs = new Set<string>();
  for (const href of hrefs) {
    let url: URL;
    try {
      url = new URL(href, `${ORIGIN}/posts/`);
    } catch {
      continue;
    }
    const match = url.pathname.match(/^\/posts\/([^/]+)\/?$/);
    if (!match) continue;
    const slug = decodeURIComponent(match[1]!);
    if (known.has(slug)) slugs.add(slug);
  }
  return [...slugs].sort();
}

async function pagingPages(page: Page): Promise<number[]> {
  const hrefs = await page
    .getByRole('navigation', { name: '文章分页' })
    .locator('a[href]')
    .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute('href') ?? ''));
  return hrefs
    .map((href) => pageFromHref(href))
    .filter((value): value is number => value !== null);
}

/** 定位分页导航里指向目标页的真实链接（有 JS 时由岛接管点击）。 */
async function pagingAnchor(page: Page, targetPage: number) {
  const nav = page.getByRole('navigation', { name: '文章分页' });
  await expect(
    nav,
    '分页导航应以 <nav aria-label="文章分页"> 输出（既有约定）；无 JS 时也必须是真实链接',
  ).toBeVisible();
  const anchors = nav.locator('a[href]');
  const hrefs = await anchors.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('href') ?? ''),
  );
  const index = hrefs.findIndex((href) => pageFromHref(href) === targetPage);
  expect(
    index,
    `分页导航里没有到第 ${targetPage} 页的真实链接，实际 href: ${JSON.stringify(hrefs)}`,
  ).toBeGreaterThanOrEqual(0);
  return anchors.nth(index);
}

interface ListRequest {
  url: string;
  page: number | null;
  perPage: number | null;
}

/** 收集浏览器侧真实发出的文章列表请求（SSR 取数不经过浏览器，天然不计入）。 */
function recordListRequests(page: Page): ListRequest[] {
  const recorded: ListRequest[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.includes('/api/collections/posts/records')) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    const rawPage = parsed.searchParams.get('page');
    const rawPerPage = parsed.searchParams.get('perPage');
    recorded.push({
      url,
      page: rawPage === null ? null : Number.parseInt(rawPage, 10),
      perPage: rawPerPage === null ? null : Number.parseInt(rawPerPage, 10),
    });
  });
  return recorded;
}

function describeRequests(requests: ListRequest[]): string {
  return JSON.stringify(requests.map((request) => request.url));
}

/**
 * 断言「元素 + 它的整条祖先链」在真实浏览器里的 computed `opacity` 都 > 0。
 *
 * 为什么不能只用 `toBeVisible()`：Playwright 的可见性判定**不包含 opacity**。
 * 而 framer-motion 在服务端会把 `initial={{ opacity: 0 }}` 直接写成
 * `style="opacity:0;..."`，于是首份 HTML 里文章/分页/错误区全都「存在但不可见」，
 * 关闭 JS 或水合前读者看不到任何内容（R2 审查阻塞项 C1）。这里读计算样式逐级校验。
 */
async function expectOpaqueAncestorChain(locator: Locator, label: string): Promise<void> {
  await expect(locator, `${label} 应可见`).toBeVisible();
  const chain = await locator.evaluate((element) => {
    const values: Array<{ node: string; opacity: number; inline: string }> = [];
    let current: Element | null = element;
    while (current) {
      const style = window.getComputedStyle(current);
      values.push({
        node: current.tagName.toLowerCase(),
        opacity: Number(style.opacity),
        inline: current.getAttribute('style') ?? '',
      });
      if (current === document.documentElement) break;
      current = current.parentElement;
    }
    return values;
  });

  expect(chain.length, `${label} 的祖先链至少包含自身`).toBeGreaterThan(0);
  for (const entry of chain) {
    expect(
      Number.isFinite(entry.opacity),
      `${label} 的 <${entry.node}> computed opacity 必须是数字`,
    ).toBe(true);
    expect(
      entry.opacity,
      `${label} 的祖先链 <${entry.node}> computed opacity 必须 > 0（首份 HTML 不能靠 JS 才显形），inline="${entry.inline}"`,
    ).toBeGreaterThan(0);
  }
}

test.beforeAll(() => {
  expect(FEED.length, '夹具至少需要 13 篇已发布文章（R2 brief 下限）').toBeGreaterThanOrEqual(13);
  expect(TOTAL_PAGES, '夹具每页 12 篇时应至少 2 页').toBeGreaterThanOrEqual(2);
  expect(DATASET.draftPost?.slug, '夹具必须保留一篇草稿用于「草稿不可见」断言').toBeTruthy();
});

/* ------------------------------------------------------------------ */
/* 一、无 JS：首份 HTML 就必须是当前页的真实文章                        */
/* ------------------------------------------------------------------ */

test.describe('无 JS · SSR 首份 HTML', () => {
  test.use({ javaScriptEnabled: false });

  test('@reading-ssr-feed A1 /posts/?page=2 首份 HTML 直出第 2 页文章与真实链接，不含第 1 页与草稿', async ({
    page,
  }) => {
    const response = await page.goto('/posts/?page=2', { waitUntil: 'domcontentloaded' });
    expect(response?.status(), '/posts/?page=2 应是可正常访问的页面（200）').toBe(200);
    const html = await response!.text();

    // 1) 响应字节（不是水合后的 DOM）里就必须有第 2 页的标题与真实文章链接。
    for (const post of PAGE_2) {
      expect(html, `首份 HTML 缺少第 2 页文章标题：${post.title}`).toContain(post.title);
      expect(html, `首份 HTML 缺少真实文章链接：/posts/${post.slug}`).toContain(`/posts/${post.slug}`);
    }

    // 2) 第 2 页不能混入第 1 页的文章：证明 SSR 取的是「URL 对应的当前页」，不是第 1 页。
    for (const post of PAGE_1) {
      expect(html, `第 2 页混入了第 1 页文章：/posts/${post.slug}`).not.toContain(`/posts/${post.slug}`);
    }

    // 3) 草稿绝不能出现。夹具只在 filter 缺少 status="published" 时才把草稿混进列表，
    //    所以这条同时覆盖「SSR 是否真的按公开过滤取数」。
    expect(html, '草稿标题不得出现在列表页').not.toContain(DATASET.draftPost.title);
    expect(html, '草稿链接不得出现在列表页').not.toContain(`/posts/${DATASET.draftPost.slug}`);
    expect(html, '草稿摘要哨兵不得出现在列表页').not.toContain('DRAFT_EXCERPT_SENTINEL');

    // 4) DOM 层（JS 已禁用，DOM 就是首份 HTML）必须渲染出第 2 页全部 12 条。
    expect(await renderedFeedSlugs(page), '第 2 页应渲染出且只渲染出第 2 页的 12 篇文章').toEqual(
      slugsOf(PAGE_2),
    );

    // 5) 无 JS 也不能「存在但隐身」：每一行及其整条祖先链 computed opacity 必须 > 0。
    for (const post of PAGE_2) {
      await expectOpaqueAncestorChain(
        page.locator(`main a[href="/posts/${post.slug}"]`).first(),
        `第 2 页文章行 /posts/${post.slug}`,
      );
    }
  });

  test('@reading-ssr-feed A2 翻页是真实 <a href>：第 2 页可回第 1 页、也可去第 3 页', async ({ page }) => {
    await page.goto('/posts/?page=2', { waitUntil: 'domcontentloaded' });

    const pages = await pagingPages(page);
    expect(pages, '第 2 页的翻页链接里必须有回到第 1 页的 href').toContain(1);
    expect(pages, '第 2 页的翻页链接里必须有去第 3 页的 href').toContain(TOTAL_PAGES);
    // 越界的页码不能被渲染成可点击链接。
    expect(pages, '翻页链接不应指向不存在的页码').not.toContain(99);

    // 分页导航与上一页/下一页同样不能在 SSR 首份 HTML 里被 opacity:0 藏起来。
    const nav = page.getByRole('navigation', { name: '文章分页' });
    await expectOpaqueAncestorChain(nav, '分页导航');
    await expectOpaqueAncestorChain(nav.locator('a[href]').first(), '分页导航内的真实链接');
    await expectOpaqueAncestorChain(page.getByRole('link', { name: '上一页' }), '上一页链接');
    await expectOpaqueAncestorChain(page.getByRole('link', { name: '下一页' }), '下一页链接');
  });

  test('@reading-ssr-feed A3 第 1 页（不带 page 参数）直出 12 篇，并有去第 2 页的真实链接', async ({
    page,
  }) => {
    const response = await page.goto('/posts/', { waitUntil: 'domcontentloaded' });
    expect(response?.status(), '/posts/ 应返回 200').toBe(200);

    expect(await renderedFeedSlugs(page), '第 1 页应渲染出 1–12 篇').toEqual(slugsOf(PAGE_1));
    expect(await pagingPages(page), '第 1 页必须有去第 2 页的翻页 href').toContain(2);
  });

  test('@reading-ssr-feed A4 非法页码收敛到第 1 页', async ({ page }) => {
    for (const probe of ['abc', '0', '-7', '']) {
      const path = `/posts/?page=${probe}`;
      const response = await page.goto(path, { waitUntil: 'domcontentloaded' });
      expect(response?.status(), `${path} 应返回 200（页码非法不等于页面不存在）`).toBe(200);
      expect(await renderedFeedSlugs(page), `${path} 应收敛到第 1 页数据`).toEqual(slugsOf(PAGE_1));
      expect(await pagingPages(page), `${path} 收敛到第 1 页后仍应有去第 2 页的链接`).toContain(2);
    }
  });

  test('@reading-ssr-feed A5 越界页码：明确区分展示，并给出回第 1 页的链接', async ({ page }) => {
    const response = await page.goto('/posts/?page=99', { waitUntil: 'domcontentloaded' });
    expect(response?.status(), '越界页仍是存在的页面，应 200 而不是 404/500').toBe(200);

    // 不能把越界页悄悄夹到最后一页，也不能伪装成空数据：不渲染任何文章行。
    expect(await renderedFeedSlugs(page), '越界页不应渲染任何文章').toEqual([]);

    const notice = page
      .locator('main [role="alert"], main [role="status"]')
      .filter({ hasText: OUT_OF_RANGE_NOTICE })
      .first();
    // 越界提示在无 JS 时也必须真的可见（祖先链 computed opacity > 0）。
    await expectOpaqueAncestorChain(notice, '越界提示');

    const hrefs = await notice
      .locator('a[href]')
      .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute('href') ?? ''));
    const pages = hrefs
      .map((href) => pageFromHref(href))
      .filter((value): value is number => value !== null);
    expect(pages, `越界提示里必须带回到第 1 页的链接，实际 href: ${JSON.stringify(hrefs)}`).toContain(1);
  });

  test('@reading-ssr-feed A6 首页直出最新 6 篇（perPage=6），不多渲染第 7 篇', async ({ page, request }) => {
    const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
    expect(response?.status(), '首页应返回 200').toBe(200);

    // 首页的口径是每页 6 篇：首份 HTML/DOM 里的夹具文章恰好是前 6 篇，
    // 第 7 篇不能因为「顺手取了默认 12 篇」而出现。
    expect(await renderedFeedSlugs(page), '首页应只直出最新 6 篇').toEqual(slugsOf(FEED.slice(0, 6)));

    // 首页 6 篇同样必须无 JS 可见（不是 opacity:0 的「幽灵行」）。
    for (const post of FEED.slice(0, 6)) {
      await expectOpaqueAncestorChain(
        page.locator(`main a[href="/posts/${post.slug}"]`).first(),
        `首页文章行 /posts/${post.slug}`,
      );
    }

    // 证据链：SSR 真的按 perPage=6 取数，而不是复用了列表页的 12 口径。
    const log = (await (await request.get(`${PB_BASE}/__requests`)).json()) as {
      requests: Array<{ url: string; ua: string }>;
    };
    expect(
      log.requests.some((entry) => entry.ua === 'node' && entry.url.includes('perPage=6')),
      `首页 SSR 未按 perPage=6 取数，实际请求：${JSON.stringify(log.requests.map((entry) => entry.url))}`,
    ).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 二、有 JS：水合复用 SSR 数据，只有主动翻页才发客户端请求              */
/* ------------------------------------------------------------------ */

test('@reading-ssr-feed B1 有 JS 访问 /posts/?page=2：水合后零重复列表请求', async ({ page }) => {
  const listRequests = recordListRequests(page);
  await installStorage(page, 'light');

  const response = await page.goto('/posts/?page=2', { waitUntil: 'load' });
  expect(response?.status(), '/posts/?page=2 应返回 200').toBe(200);

  // 首屏就应该直接是 SSR 数据（不是骨架）：SSR 已经给了文章链接。
  await expect(
    page.locator(`main a[href="/posts/${PAGE_2[0]!.slug}"]`),
    '首屏应直接渲染第 2 页文章链接（SSR 直出，不是骨架）',
  ).toBeVisible();

  // `client:visible` 需要列表进入视口才会水合；滚到底再等网络静默，
  // 给水合后的首次 effect 充分时间暴露「重复请求」。
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);

  expect(
    listRequests,
    `水合后不得为当前页再发一次列表请求，实际发出：${describeRequests(listRequests)}`,
  ).toEqual([]);
});

test('@reading-ssr-feed B2 主动翻页才发客户端请求：恰好 1 次、URL 与内容同步', async ({ page }) => {
  const listRequests = recordListRequests(page);
  await installStorage(page, 'light');

  await page.goto('/posts/?page=2', { waitUntil: 'load' });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForLoadState('networkidle');

  // 点击第 3 页链接：必须由岛接管（而不是整页导航后让 SSR 再取一次）。
  const target = await pagingAnchor(page, TOTAL_PAGES);
  await target.click();

  await expect
    .poll(
      () => listRequests.filter((request) => request.page === TOTAL_PAGES).length,
      {
        timeout: 10_000,
        message: `主动翻页必须发 1 次客户端列表请求（当前记录：${describeRequests(listRequests)}）`,
      },
    )
    .toBe(1);

  // 只发一次：重复点击/请求序号错乱都不能变成多次同页请求。
  expect(
    listRequests.filter((request) => request.page === TOTAL_PAGES).length,
    `第 ${TOTAL_PAGES} 页被请求了多次：${describeRequests(listRequests)}`,
  ).toBe(1);
  // 当前页（第 2 页）的请求一次都不该出现。
  expect(
    listRequests.filter((request) => request.page === 2),
    `第 2 页被客户端重复请求：${describeRequests(listRequests)}`,
  ).toEqual([]);
  // 每页 12 篇的口径必须进入请求（缺省 10 会让分页边界错位）。
  const pageRequest = listRequests.find((request) => request.page === TOTAL_PAGES);
  expect(
    pageRequest?.perPage === null || pageRequest?.perPage === PER_PAGE,
    `客户端翻页请求的 perPage 应为 ${PER_PAGE}，实际：${pageRequest?.url}`,
  ).toBe(true);

  // URL 同步 + 内容切换。
  await expect(page, '翻页后 URL 的 ?page= 应同步为第 3 页').toHaveURL(
    new RegExp(`[?&]page=${TOTAL_PAGES}(?:&|#|$)`),
  );
  await expect(
    page.locator(`main a[href="/posts/${PAGE_3[0]!.slug}"]`),
    '第 3 页的唯一一篇文章应渲染出来',
  ).toBeVisible();
  await expect(
    page.locator(`main a[href="/posts/${PAGE_2[0]!.slug}"]`),
    '切到第 3 页后不应残留第 2 页文章',
  ).toHaveCount(0);
});

/* ------------------------------------------------------------------ */
/* 三、PB 故障：HTTP 503 + 可见错误与重试入口                           */
/* ------------------------------------------------------------------ */

test.describe('PB 故障', () => {
  // 关掉 JS：这条断言的是「首份 HTML 的 503 分支」，不能再被客户端水合修补。
  test.use({ javaScriptEnabled: false });

  test('@reading-ssr-feed C1 列表取数故障 → HTTP 503 + 可见错误与重试入口', async ({
    page,
    request,
  }) => {
    const setControl = async (payload: { failPostsList: number; scope?: string }) => {
      const response = await request.post(`${PB_BASE}/__control`, { data: payload });
      expect(response.ok(), '夹具 /__control 故障注入接口应可用').toBe(true);
    };

    // 注入多次失败：即使实现内部有一次重试，也不该把故障伪装成正常页面。
    await setControl({ failPostsList: 5, scope: 'ssr' });
    try {
      // 用没有被其它用例取过的页码，排除 SSR 进程内缓存的干扰。
      const response = await page.goto('/posts/?page=7', { waitUntil: 'domcontentloaded' });
      expect(
        response?.status(),
        'PB 取数故障时列表页应返回 503，而不是 200 空列表（那会把故障伪装成「暂无文章」）',
      ).toBe(503);

      const html = await response!.text();
      expect(html, '503 首份 HTML 必须有可见错误提示').toMatch(FAILURE_NOTICE);
      expect(html, '503 页面不应渲染任何文章链接').not.toContain(`/posts/${PAGE_1[0]!.slug}`);

      const alert = page.locator('main [role="alert"]').first();
      await expectOpaqueAncestorChain(alert, '503 错误区');
      await expect(alert, '错误区需要说明是取数故障').toContainText(FAILURE_NOTICE);
      expect(
        await alert.locator('a[href], button').count(),
        '503 错误区至少要有 1 个可点击的重试或返回入口',
      ).toBeGreaterThan(0);

      // 证据链：故障确实由夹具注入，且 SSR 真的去取了这一页（不是被缓存掩盖成 200）。
      const log = (await (await request.get(`${PB_BASE}/__requests`)).json()) as {
        requests: Array<{ url: string; ua: string }>;
        injected: unknown[];
      };
      expect(log.injected.length, '夹具应记录到本次注入的失败请求').toBeGreaterThanOrEqual(1);
      expect(
        log.requests.some((entry) => entry.ua === 'node' && entry.url.includes('page=7')),
        `SSR 必须真的为 /posts/?page=7 取过数，实际请求：${JSON.stringify(log.requests.map((entry) => entry.url))}`,
      ).toBe(true);
    } finally {
      await setControl({ failPostsList: 0 });
    }
  });
});
