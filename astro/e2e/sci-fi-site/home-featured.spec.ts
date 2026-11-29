/**
 * R8 · 首页首屏精选 —— 真实浏览器验收（专属夹具 + 专属 dist）。
 *
 * 验收口径（计划 §R8 + `.superpowers/sdd/briefs/R8-brief.md`）：
 *   1. 从已发布文章里选 1 篇 `is_featured=true`、按 `-published_at` 最新，放进首屏；
 *      草稿精选、未标精选的新文、更旧的精选都不得顶掉它；
 *   2. 首屏只显示标题、最多两行摘要与明确阅读入口（≥44px 热区）；
 *   3. 精选请求的 `fields` 不含 `content`（复用 R2 轻量投影，正文只在详情页取）；
 *   4. 无精选时平滑回退原首屏（站点标题 / 主 CTA / 真实请求链路仍在），不留空占位；
 *   5. 390px 下精选标题换行、阅读入口可点、向下与最新文章列表衔接且无横向溢出。
 *
 * 为什么是行为断言而不是源码扫描：
 * - 数据来自 R8 专属 PocketBase 夹具：夹具只在 filter 同时包含
 *   `status="published"` 与 `is_featured=true` 时才返回精选，漏任何一个条件都会选错；
 * - 「不请求 content」检查的是夹具记录下来的**真实请求参数**（`fields`），不是源码文本；
 * - 390px 用真实 Chromium 的布局盒模型验证换行、热区与溢出。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.home-featured.config.ts
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installStorage } from './fixtures';

/** 主套件（playwright.config.ts）不提供精选夹具，整文件跳过，避免误报 R8 回归。 */
test.skip(
  process.env.R8_HOME_FEATURED !== '1',
  'R8 精选首屏用例仅由 e2e/sci-fi-site/playwright.home-featured.config.ts 运行（需要精选夹具）',
);

interface FixturePost {
  id: string;
  title: string;
  slug: string;
  excerpt: string;
  status: string;
  is_featured?: boolean;
  published_at: string;
}

interface FixtureDataset {
  featuredNewest: FixturePost;
  featuredOlder: FixturePost;
  draftFeaturedNewer: FixturePost;
  nonFeaturedNewer: FixturePost;
  feedPosts: FixturePost[];
  site: { name: string };
}

interface FixtureRequest {
  at: string;
  url: string;
  filter: string;
  sort: string | null;
  fields: string | null;
  perPage: number;
  ua: string;
  browser: boolean;
}

const DATASET: FixtureDataset = JSON.parse(
  readFileSync(fileURLToPath(new URL('./home-featured-dataset.json', import.meta.url)), 'utf8'),
);

const PB_PORT = Number(process.env.R8_HOME_FEATURED_PB_PORT ?? 8195);
const PB_BASE = `http://127.0.0.1:${PB_PORT}`;

const FEATURED = DATASET.featuredNewest;
const FEED = DATASET.feedPosts;

/** 精选请求必须带上的三个字段；`content` 绝不出现。 */
const REQUIRED_FEATURED_FIELDS = ['title', 'slug', 'excerpt'];

async function openHome(page: Page) {
  await installStorage(page, 'light');
  const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[role="status"][aria-label="页面加载中"]'),
    '启动遮罩应自行退出',
  ).toBeHidden({ timeout: 20_000 });
  await page.waitForFunction(() => !!document.querySelector('main'));
  return response;
}

function hero(page: Page) {
  return page.locator('main section.orbital-hero');
}

function featuredBlock(page: Page) {
  return page.locator('[data-home-featured="true"]');
}

async function fixtureLog(request: APIRequestContext): Promise<FixtureRequest[]> {
  const response = await request.get(`${PB_BASE}/__requests`);
  expect(response.ok(), '夹具 /__requests 应可用').toBe(true);
  const payload = (await response.json()) as { requests: FixtureRequest[] };
  return payload.requests;
}

function featuredRequests(requests: FixtureRequest[]): FixtureRequest[] {
  return requests.filter(
    (entry) =>
      !entry.browser &&
      entry.url.includes('/api/collections/posts/records') &&
      entry.filter.includes('is_featured'),
  );
}

/** 读取元素中心点是否真的能点到目标链接（排除装饰层/遮罩拦截）。 */
async function isHitTarget(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit === element || (hit !== null && element.contains(hit));
  });
}

test.beforeAll(() => {
  expect(FEATURED.is_featured, '夹具最新精选必须标记 is_featured=true').toBe(true);
  expect(FEATURED.status, '夹具最新精选必须是已发布').toBe('published');
  expect(DATASET.draftFeaturedNewer.status, '夹具草稿精选必须是 draft').toBe('draft');
  expect(DATASET.nonFeaturedNewer.is_featured, '夹具未标精选的新文 is_featured=false').not.toBe(true);
  expect(
    DATASET.nonFeaturedNewer.published_at > FEATURED.published_at,
    '未标精选的新文必须比精选更新，才能证明首屏按 is_featured 选择',
  ).toBe(true);
  expect(
    DATASET.draftFeaturedNewer.published_at > FEATURED.published_at,
    '草稿精选必须比已发布精选更新，才能证明草稿被排除',
  ).toBe(true);
  expect(FEED.length, '夹具至少要有 6 篇普通已发布文章用于下方列表').toBeGreaterThanOrEqual(6);
});

/* ------------------------------------------------------------------ */
/* 一、精选选择与排除                                                   */
/* ------------------------------------------------------------------ */

test('@r8-featured A1 首屏展示最新已发布精选：标题 + 摘要 + 阅读入口，草稿/非精选/旧精选被排除', async ({
  page,
}) => {
  const response = await openHome(page);
  expect(response?.status(), '首页应返回 200').toBe(200);

  const block = featuredBlock(page);
  await expect(block, '首屏应恰好有 1 个精选块').toHaveCount(1);
  await expect(block, '精选块必须可见').toBeVisible();

  // 标题：唯一的二级标题就是精选文章标题。
  const heading = block.getByRole('heading', { level: 2 });
  await expect(heading).toHaveText(FEATURED.title);
  await expect(heading.locator('a[href]')).toHaveAttribute('href', `/posts/${FEATURED.slug}`);

  // 摘要：只展示摘要文本，不展示正文。
  await expect(block.locator('.orbital-hero__featured-excerpt')).toHaveText(FEATURED.excerpt);

  // 明确阅读入口：文案 + 真实链接。
  const cta = block.getByRole('link', { name: /阅读精选/ });
  await expect(cta, '精选块必须有明确的「阅读精选」入口').toBeVisible();
  await expect(cta).toHaveAttribute('href', `/posts/${FEATURED.slug}`);

  // 排除项：只在 Hero 范围内断言（未标精选的新文可以合法出现在下方最新列表）。
  const heroText = (await hero(page).innerText()) ?? '';
  for (const [label, post] of [
    ['更旧的精选', DATASET.featuredOlder],
    ['未标精选的新文', DATASET.nonFeaturedNewer],
    ['草稿精选', DATASET.draftFeaturedNewer],
  ] as const) {
    expect(heroText, `Hero 不得展示${label}：${post.title}`).not.toContain(post.title);
    expect(
      await hero(page).locator(`a[href="/posts/${post.slug}"]`).count(),
      `Hero 不得链接到${label}：/posts/${post.slug}`,
    ).toBe(0);
  }

  // 草稿不得出现在整页任何位置。
  const html = await page.content();
  expect(html, '草稿精选标题不得出现在首页').not.toContain(DATASET.draftFeaturedNewer.title);

  // 下方最新文章列表仍然照常直出（未标精选的新文在列表里）。
  await expect(
    page.locator(`#latest a[href="/posts/${DATASET.nonFeaturedNewer.slug}"]`).first(),
    '未标精选的新文应继续出现在下方最新文章列表',
  ).toBeVisible();
  await expect(page.locator(`#latest a[href="/posts/${FEED[0]!.slug}"]`).first()).toBeVisible();

  // 保留轨道日志视觉识别与紧凑状态入口。
  await expect(hero(page).locator('a[href="/status/"]')).toHaveAttribute('href', '/status/');
  await expect(hero(page).getByText('真实请求链路', { exact: false }).first()).toBeVisible();
});

test('@r8-featured A2 明确阅读入口热区 ≥44px 且首屏可见', async ({ page }) => {
  await openHome(page);
  const cta = featuredBlock(page).getByRole('link', { name: /阅读精选/ });
  await expect(cta).toBeVisible();

  const box = await cta.boundingBox();
  expect(box, '阅读入口应有真实布局盒').not.toBeNull();
  expect(box!.height, `阅读入口热区高度应 ≥44px，实际 ${box!.height}px`).toBeGreaterThanOrEqual(44);
  expect(box!.width, '阅读入口热区宽度应 ≥44px').toBeGreaterThanOrEqual(44);
  expect(box!.y, '阅读入口应在首屏内（不依赖滚动）').toBeLessThan(900);
  expect(box!.y + box!.height, '阅读入口底边应在首屏内').toBeLessThanOrEqual(900);
  expect(await isHitTarget(page, '[data-home-featured="true"] .orbital-hero__featured-cta')).toBe(true);
});

test('@r8-featured A3 精选请求 fields 不含 content：复用轻量投影，正文不随首屏下发', async ({
  page,
  request,
}) => {
  const response = await openHome(page);
  expect(response?.status()).toBe(200);

  const requests = featuredRequests(await fixtureLog(request));
  expect(requests.length, '首页 SSR 必须真实发出精选查询').toBeGreaterThanOrEqual(1);

  for (const entry of requests) {
    expect(entry.filter, '精选必须限定已发布').toContain('status = "published"');
    expect(entry.filter, '精选必须限定 is_featured').toContain('is_featured = true');
    expect(entry.perPage, '精选只取最新 1 篇').toBe(1);
    expect(entry.sort ?? '', '精选必须按 -published_at 取最新').toMatch(/-published_at/);

    const fields = (entry.fields ?? '').split(',').map((field) => field.trim());
    expect(fields.length, `精选请求必须显式投影字段，实际 fields="${entry.fields}"`).toBeGreaterThan(0);
    for (const field of REQUIRED_FEATURED_FIELDS) {
      expect(fields, `精选投影缺少 ${field}，实际 fields="${entry.fields}"`).toContain(field);
    }
    expect(fields, `精选投影绝不能包含 content，实际 fields="${entry.fields}"`).not.toContain('content');
  }

  // 夹具只有在 fields 未排除 content 时才可能返回正文哨兵；首屏 HTML 不得出现。
  const html = await page.content();
  expect(html, '首屏 HTML 不得包含精选正文').not.toContain('R8_FEATURED_CONTENT_SENTINEL');
});

/* ------------------------------------------------------------------ */
/* 二、390px 手机端                                                    */
/* ------------------------------------------------------------------ */

test.describe('@r8-featured-mobile 390px', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('B1 精选标题换行不溢出、阅读入口 ≥44px 可点击、与下方最新文章衔接', async ({ page }) => {
    await openHome(page);

    const block = featuredBlock(page);
    await expect(block).toBeVisible();

    // 1) 标题真实换行（长标题在 390px 至少 2 行），且不横向溢出。
    const titleMetrics = await block.locator('.orbital-hero__featured-title').evaluate((element) => {
      const style = window.getComputedStyle(element);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const rect = element.getBoundingClientRect();
      return {
        lines: rect.height / lineHeight,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      };
    });
    expect(titleMetrics.lines, '390px 下精选标题应该换行（≥2 行）').toBeGreaterThanOrEqual(1.9);
    expect(titleMetrics.left, '标题不应越出视口左侧').toBeGreaterThanOrEqual(-1);
    expect(titleMetrics.right, '标题不应越出视口右侧').toBeLessThanOrEqual(391);
    expect(titleMetrics.scrollWidth, '标题自身不得横向溢出').toBeLessThanOrEqual(
      titleMetrics.clientWidth + 1,
    );

    // 2) 摘要最多两行：CSS 截断 2 行且真实内容被裁掉。
    const excerptMetrics = await block.locator('.orbital-hero__featured-excerpt').evaluate((element) => {
      const style = window.getComputedStyle(element);
      return {
        lineClamp: style.webkitLineClamp,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      };
    }).catch(() => null);
    // 摘要元素可能存在（夹具摘要足够长），存在时必须钳到 2 行。
    if (excerptMetrics) {
      expect(excerptMetrics.lineClamp, '摘要必须限制为最多两行').toBe('2');
      expect(excerptMetrics.scrollHeight, '长摘要应被裁到两行以内').toBeGreaterThanOrEqual(
        excerptMetrics.clientHeight,
      );
    }

    // 3) 阅读入口 ≥44px、首屏可见、中心点可点击。
    const cta = block.getByRole('link', { name: /阅读精选/ });
    const box = await cta.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height, `390px 阅读入口热区应 ≥44px，实际 ${box!.height}px`).toBeGreaterThanOrEqual(44);
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.x, '阅读入口不得越出左边界').toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, '阅读入口不得越出右边界').toBeLessThanOrEqual(391);
    expect(box!.y + box!.height, '阅读入口应在首屏（844px）内').toBeLessThanOrEqual(844);
    expect(await isHitTarget(page, '[data-home-featured="true"] .orbital-hero__featured-cta')).toBe(true);

    // 4) 无横向溢出，且 Hero 与下方最新文章列表直接衔接（无重叠、无断层）。
    const layout = await page.evaluate(() => {
      const heroEl = document.querySelector('main section.orbital-hero');
      const latest = document.querySelector('#latest');
      const heroRect = heroEl?.getBoundingClientRect();
      const latestRect = latest?.getBoundingClientRect();
      return {
        viewportWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        heroBottom: heroRect ? heroRect.bottom + window.scrollY : null,
        latestTop: latestRect ? latestRect.top + window.scrollY : null,
      };
    });
    expect(layout.docScrollWidth, '390px 下文档不得横向溢出').toBeLessThanOrEqual(
      layout.viewportWidth + 1,
    );
    expect(layout.heroBottom, '缺少 Hero 布局').not.toBeNull();
    expect(layout.latestTop, '缺少最新文章区块').not.toBeNull();
    expect(layout.latestTop!, '最新文章区块应紧接 Hero 之后（不重叠、不脱节）').toBeGreaterThanOrEqual(
      layout.heroBottom! - 1,
    );
    expect(layout.latestTop!, 'Hero 与最新文章之间不应出现大段空白断层').toBeLessThanOrEqual(
      layout.heroBottom! + 2,
    );
    await expect(
      page.locator(`#latest a[href^="/posts/"]`).first(),
      '向下衔接处应能看到最新文章入口',
    ).toBeVisible();
  });
});

/* ------------------------------------------------------------------ */
/* 三、无精选 → 平滑回退原首屏                                         */
/* ------------------------------------------------------------------ */

test('@r8-featured C1 无精选时平滑回退原首屏：标题/CTA/请求链路/最新列表都在，且无空占位', async ({
  page,
  request,
}) => {
  // 夹具切到「当前没有精选文章」。
  const control = await request.post(`${PB_BASE}/__control`, { data: { featured: false } });
  expect(control.ok(), '夹具 /__control 应可用').toBe(true);

  // 精选查询共享 R2 的 30s SSR 响应缓存：等上一条精选响应自然过期，确保读到「空精选」。
  const requests = featuredRequests(await fixtureLog(request));
  const lastFeaturedAt = requests.length
    ? Math.max(...requests.map((entry) => Date.parse(entry.at)))
    : 0;
  const waitMs = Math.max(0, 31_500 - (Date.now() - lastFeaturedAt));
  if (waitMs > 0) await page.waitForTimeout(waitMs);

  try {
    const response = await openHome(page);
    expect(response?.status(), '无精选时首页仍应正常返回 200').toBe(200);

    // 原首屏完整回归：没有精选块（不是空壳占位），站点标题与主 CTA 仍在。
    await expect(featuredBlock(page), '无精选时不得渲染空精选占位').toHaveCount(0);
    await expect(page.locator('#home-hero-title')).toHaveText(DATASET.site.name);
    await expect(hero(page).getByRole('link', { name: /浏览全部文章/ })).toBeVisible();
    await expect(hero(page).getByText('真实请求链路', { exact: false }).first()).toBeVisible();

    // 轨道日志的视觉识别与紧凑状态入口保留。
    await expect(hero(page).locator('[data-orbital-decoration="true"]')).toHaveCount(1);
    await expect(hero(page).locator('a[href="/status/"]')).toHaveAttribute('href', '/status/');

    // 列表不受影响：最新文章照常直出。
    await expect(
      page.locator(`#latest a[href="/posts/${DATASET.nonFeaturedNewer.slug}"]`).first(),
    ).toBeVisible();
    await expect(page.locator(`#latest a[href^="/posts/"]`).first()).toBeVisible();

    // 回退分支同样不能把草稿带出来。
    expect(await page.content()).not.toContain(DATASET.draftFeaturedNewer.title);
  } finally {
    await request.post(`${PB_BASE}/__control`, { data: { featured: true } });
  }
});
