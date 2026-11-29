/**
 * R7 · 归档真实总数、Asia/Shanghai 年份分组、按年份分页与故障态（回归：
 * `perPage=500` 硬截断却显示为全站总数；异常被 `catch {}` 吞掉后伪装成
 * 「暂无归档文章」；年份分组依赖运行时时区导致跨年错位）。
 *
 * 验收口径（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R7）：
 *   1. 501 篇已发布（2026: 380 / 2025: 121）时，页面显示真实总数 501，而不是 500；
 *   2. 第 501 篇（最早一篇 `oldest-2025`）可通过真实 `<a href>` 翻页到达；
 *   3. 跨年 UTC 边界按 Asia/Shanghai 归属：`2025-12-31T18:00:00Z` 属于 2026 年 1 月，
 *      `2025-12-31T15:59:59.999Z` 仍属 2025 年 12 月；
 *   4. 同一时间戳按 id 倒序稳定排序；
 *   5. 非法页码收敛到第 1 页；越界页/年份无文章与「真故障」互相区分；
 *   6. PB 故障返回 HTTP 503 + `role="alert"` 可重试入口，绝不显示
 *      「暂无归档文章」或「共 0 篇」；故障恢复后刷新正常展示。
 *
 * 为什么关闭 JS：归档页是纯 Astro SSR，没有任何交互岛。关闭 JS 后 DOM 就是
 * 首份 HTML，正好证明「无 JS 也能翻页」与「SSR 直出真实总数」。
 *
 * 运行：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.archive.config.ts
 */
import { test, expect, type Page } from '@playwright/test';

/**
 * 本文件需要 501 篇真实分页数据。主套件（playwright.config.ts）把 SSR 的 PB
 * 指向不监听端口、只能验证故障态；因此只有专属配置会设置 ARCHIVE_E2E=1，
 * 主套件下整文件跳过。
 */
test.skip(
  process.env.ARCHIVE_E2E !== '1',
  'R7 归档用例仅由 e2e/sci-fi-site/playwright.archive.config.ts 运行（需要 501 篇夹具）',
);

const PB_BASE = process.env.ARCHIVE_E2E_PB_BASE ?? 'http://127.0.0.1:8196';

interface ArchiveMeta {
  totalItems: number;
  years: Array<{ year: number; totalItems: number; totalPages: number }>;
  perPage: number;
  sameTimestamp: { page: number; before: string; after: string };
  oldest: { slug: string; year: number; page: number };
  boundary: { belongsTo2026: string; belongsTo2025: string };
  draftTitles: string[];
}

/** 夹具的期望值；spec 不复制生成算法。 */
let META: ArchiveMeta;

const TOTAL = () => META.totalItems;
const PER_PAGE = () => META.perPage;
const YEAR_2026 = () => META.years.find((entry) => entry.year === 2026)!;
const YEAR_2025 = () => META.years.find((entry) => entry.year === 2025)!;

/** 所有文章行的真实链接（只看 /posts/<slug>，排除导航噪声）。 */
async function articleHrefs(page: Page): Promise<string[]> {
  return page
    .locator('main a[href]')
    .evaluateAll((anchors) =>
      anchors
        .map((anchor) => anchor.getAttribute('href') ?? '')
        .filter((href) => /^\/posts\/[^/?#]+\/?$/.test(href)),
    );
}

async function articleSlugs(page: Page): Promise<string[]> {
  const hrefs = await articleHrefs(page);
  return hrefs
    .map((href) => decodeURIComponent(href.replace(/^\/posts\//, '').replace(/\/$/, '')))
    .sort();
}

function yearNav(page: Page) {
  return page.getByRole('navigation', { name: '归档年份' });
}

function pagingNav(page: Page) {
  return page.getByRole('navigation', { name: '归档分页' });
}

async function pagingHrefs(page: Page): Promise<string[]> {
  return pagingNav(page)
    .locator('a[href]')
    .evaluateAll((anchors) => anchors.map((anchor) => anchor.getAttribute('href') ?? ''));
}

test.beforeAll(async ({ request }) => {
  const response = await request.get(`${PB_BASE}/__meta`);
  expect(response.ok(), '归档夹具 /__meta 应可用').toBe(true);
  META = (await response.json()) as ArchiveMeta;
  expect(META.totalItems, '夹具必须是 500 篇以上，才能覆盖旧实现的 500 条截断').toBeGreaterThan(500);
  expect(META.years.map((entry) => entry.year)).toEqual([2026, 2025]);
});

// 归档页没有交互岛：关闭 JS 后断言的就是 SSR 首份 HTML。
test.use({ javaScriptEnabled: false });
test.describe.configure({ mode: 'serial' });

/* ------------------------------------------------------------------ */
/* 一、故障态：503 + 可重试入口，绝不伪装成空归档（必须最先跑，缓存为空）  */
/* ------------------------------------------------------------------ */

test('@archive E1 PB 故障 → HTTP 503 + role=alert + 重试；恢复后重试正常展示', async ({
  page,
  request,
}) => {
  const inject = async (failPostsList: number) => {
    const response = await request.post(`${PB_BASE}/__control`, { data: { failPostsList } });
    expect(response.ok(), '夹具 /__control 故障注入接口应可用').toBe(true);
  };

  await inject(5);
  try {
    const failed = await page.goto('/archive', { waitUntil: 'domcontentloaded' });
    expect(failed?.status(), 'PB 取数故障时归档页应返回 503，而不是 200 空归档').toBe(503);

    // 故障态绝不能出现「暂无归档文章」/「共 0 篇已发布文章」这类伪装。
    const html = await failed!.text();
    expect(html, '故障态不得显示空归档文案').not.toContain('暂无归档文章');
    expect(html, '故障态不得显示 0 篇总数').not.toMatch(/共\s*0\s*篇/);
    // 页头仍然唯一可见，便于全站不变量继续断言 503 路由。
    await expect(page.locator('h1:visible'), '故障页仍应有唯一可见 h1').toHaveCount(1);

    const alert = page.locator('main [role="alert"]').first();
    await expect(alert, '503 必须给出可见错误区').toBeVisible();
    const retry = alert.getByRole('link', { name: /重试/ });
    await expect(retry, '错误区必须有可点击的重试入口').toBeVisible();

    // 证据链：SSR 真的去取了数据（不是本地凭空 503）。
    const log = (await (await request.get(`${PB_BASE}/__requests`)).json()) as {
      injected: unknown[];
    };
    expect(log.injected.length, '夹具应记录到注入失败的 SSR 列表请求').toBeGreaterThanOrEqual(1);

    // 恢复后点击重试（真实 <a href>，无 JS 也走整页导航）→ 200 真实内容。
    await inject(0);
    const [retried] = await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      retry.click(),
    ]);
    expect(retried?.status(), '故障恢复后重试应返回 200').toBe(200);
    await expect(page.locator('main'), '恢复后必须显示真实总数').toContainText(
      `共 ${TOTAL()} 篇已发布文章`,
    );
    await expect(page.locator('main')).not.toContainText('暂无归档文章');
    await expect(alert).toHaveCount(0);
  } finally {
    await inject(0);
  }
});

/* ------------------------------------------------------------------ */
/* 二、真实总数 + 默认年份 + 年份导航 + 真实分页链接                     */
/* ------------------------------------------------------------------ */

test('@archive E2 /archive：真实总数 501（不是 500）、默认最新年份、年份导航与真实翻页链接', async ({
  page,
}) => {
  const response = await page.goto('/archive', { waitUntil: 'domcontentloaded' });
  expect(response?.status()).toBe(200);

  await expect(page.locator('main')).toContainText(`共 ${TOTAL()} 篇已发布文章`);
  // 旧实现会把 perPage=500 截断后的 500 当总数。
  await expect(page.locator('main')).not.toContainText(`共 ${TOTAL() - 1} 篇`);

  // 默认展示最新有文章的年份。
  await expect(page.getByRole('heading', { level: 2, name: '2026' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('暂无归档文章');

  // 年份导航里每一年都有真实链接与真实篇数。
  const nav = yearNav(page);
  await expect(nav).toBeVisible();
  for (const entry of META.years) {
    const link = nav.getByRole('link', { name: new RegExp(String(entry.year)) });
    await expect(link, `${entry.year} 年导航链接`).toBeVisible();
    await expect(link).toHaveAttribute('href', new RegExp(`^/archive\\?year=${entry.year}$`));
    await expect(nav).toContainText(new RegExp(`${entry.totalItems}\\s*篇`));
  }

  // 第 1 页只有 perPage 篇，翻页是真实 <a href>（无 JS 可整页导航）。
  expect((await articleHrefs(page)).length).toBe(PER_PAGE());
  const hrefs = await pagingHrefs(page);
  expect(hrefs, '必须提供去第 2 页的真实链接').toContain('/archive?year=2026&page=2');
  expect(hrefs, '必须能一步跳到最后一页').toContain(`/archive?year=2026&page=${YEAR_2026().totalPages}`);
  // 越界页码不能渲染成可点击链接。
  expect(hrefs.some((href) => href.includes(`page=${YEAR_2026().totalPages + 1}`))).toBe(false);

  // 草稿绝不出现（夹具只在 filter 含 status="published" 时才隐藏草稿）。
  for (const title of META.draftTitles) {
    await expect(page.locator('main')).not.toContainText(title);
  }
});

test('@archive E3 无 JS 真实翻页：第 2 页由链接直达，内容与第 1 页不重复', async ({ page }) => {
  const first = await page.goto('/archive?year=2026&page=1', { waitUntil: 'domcontentloaded' });
  expect(first?.status()).toBe(200);
  const page1 = await articleSlugs(page);

  const second = await page.goto('/archive?year=2026&page=2', { waitUntil: 'domcontentloaded' });
  expect(second?.status()).toBe(200);
  const page2 = await articleSlugs(page);

  expect(page2).toHaveLength(PER_PAGE());
  expect(page2.some((slug) => page1.includes(slug)), '相邻页不得重复').toBe(false);
  // 分页导航里必须有回第 1 页的真实链接。
  expect(await pagingHrefs(page)).toContain('/archive?year=2026');
  await expect(page.getByRole('link', { name: '上一页' })).toHaveAttribute(
    'href',
    '/archive?year=2026',
  );
});

/* ------------------------------------------------------------------ */
/* 三、501 篇全量可达：年份分页覆盖 380/121，第 501 篇在最后一页          */
/* ------------------------------------------------------------------ */

test('@archive E4 2026 年 8 页覆盖全部 380 篇，无重复无遗漏且草稿不计入', async ({ page }) => {
  const collected: string[] = [];
  for (let pageNumber = 1; pageNumber <= YEAR_2026().totalPages; pageNumber += 1) {
    const response = await page.goto(`/archive?year=2026&page=${pageNumber}`, {
      waitUntil: 'domcontentloaded',
    });
    expect(response?.status()).toBe(200);
    const slugs = await articleSlugs(page);
    if (pageNumber < YEAR_2026().totalPages) {
      expect(slugs, '非末页应满 perPage 篇').toHaveLength(PER_PAGE());
    }
    collected.push(...slugs);
    for (const title of META.draftTitles) {
      await expect(page.locator('main')).not.toContainText(title);
    }
  }

  expect(collected).toHaveLength(YEAR_2026().totalItems);
  expect(new Set(collected).size, '跨页不得重复').toBe(YEAR_2026().totalItems);
});

test('@archive E5 第 501 篇（最早一篇）在 2025 年最后一页可达', async ({ page }) => {
  const response = await page.goto(
    `/archive?year=${META.oldest.year}&page=${META.oldest.page}`,
    { waitUntil: 'domcontentloaded' },
  );
  expect(response?.status()).toBe(200);
  await expect(
    page.locator(`main a[href="/posts/${META.oldest.slug}"]`),
    `第 ${META.oldest.page} 页应能到达全站最早的一篇 ${META.oldest.slug}`,
  ).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: '2025' })).toBeVisible();

  // 2025 年共 3 页，年份导航的篇数必须是真实值。
  await expect(yearNav(page)).toContainText(new RegExp(`${YEAR_2025().totalItems}\\s*篇`));
});

/* ------------------------------------------------------------------ */
/* 四、时区与稳定排序                                                    */
/* ------------------------------------------------------------------ */

test('@archive E6 跨年 UTC 边界按 Asia/Shanghai 归属，不出现年末错位', async ({ page }) => {
  const in2026 = await page.goto(`/archive?year=2026&page=${YEAR_2026().totalPages}`, {
    waitUntil: 'domcontentloaded',
  });
  expect(in2026?.status()).toBe(200);
  await expect(
    page.locator(`main a[href="/posts/${META.boundary.belongsTo2026}"]`),
    '2025-12-31T18:00Z（上海 2026-01-01 02:00）必须归入 2026 年 1 月',
  ).toBeVisible();
  await expect(page.locator('main')).toContainText('1 月');
  await expect(
    page.locator(`main a[href="/posts/${META.boundary.belongsTo2025}"]`),
    '2025-12-31T15:59:59.999Z 仍属 2025 年，不得混入 2026 年',
  ).toHaveCount(0);

  const in2025 = await page.goto('/archive?year=2025', {
    waitUntil: 'domcontentloaded',
  });
  expect(in2025?.status()).toBe(200);
  await expect(
    page.locator(`main a[href="/posts/${META.boundary.belongsTo2025}"]`),
    '2025 年最后一天的文章应归入 2025 年 12 月',
  ).toBeVisible();
  await expect(
    page.locator(`main a[href="/posts/${META.boundary.belongsTo2026}"]`),
  ).toHaveCount(0);
});

test('@archive E7 同一时间戳按 id 倒序稳定排序', async ({ page }) => {
  const response = await page.goto(
    `/archive?year=2026&page=${META.sameTimestamp.page}`,
    { waitUntil: 'domcontentloaded' },
  );
  expect(response?.status()).toBe(200);

  const hrefs = await articleHrefs(page);
  const before = hrefs.indexOf(`/posts/${META.sameTimestamp.before}`);
  const after = hrefs.indexOf(`/posts/${META.sameTimestamp.after}`);
  expect(before, '同时间戳的前一篇必须在本页').toBeGreaterThanOrEqual(0);
  expect(after, '同时间戳的后一篇必须在本页').toBeGreaterThanOrEqual(0);
  expect(before, '同一时间戳必须以 id 倒序兜底（不得抖动）').toBeLessThan(after);
});

/* ------------------------------------------------------------------ */
/* 五、参数收敛与空态区分                                                */
/* ------------------------------------------------------------------ */

test('@archive E8 非法页码（abc / 0 / -7）收敛到第 1 页', async ({ page }) => {
  await page.goto('/archive?year=2026', { waitUntil: 'domcontentloaded' });
  const page1 = await articleSlugs(page);

  for (const probe of ['abc', '0', '-7', '']) {
    const response = await page.goto(`/archive?year=2026&page=${probe}`, {
      waitUntil: 'domcontentloaded',
    });
    expect(response?.status(), `page=${probe} 应返回 200`).toBe(200);
    expect(await articleSlugs(page), `page=${probe} 应收敛到第 1 页内容`).toEqual(page1);
  }
});

test('@archive E9 越界页：明确提示 + 回第 1 页链接，不伪装成空归档/故障', async ({ page }) => {
  const response = await page.goto('/archive?year=2026&page=99', {
    waitUntil: 'domcontentloaded',
  });
  expect(response?.status(), '越界页码仍是存在的页面，应 200 而不是 404/500/503').toBe(200);

  expect(await articleHrefs(page), '越界页不渲染任何文章行').toEqual([]);
  const notice = page
    .locator('main [role="status"], main [role="alert"]')
    .filter({ hasText: /第 99 页不存在|越界|超出/ })
    .first();
  await expect(notice).toBeVisible();
  await expect(notice.locator('a[href="/archive?year=2026"]'), '提示里必须有回第 1 页的链接').toBeVisible();
  await expect(page.locator('main')).not.toContainText('暂无归档文章');
});

test('@archive E10 指定年份无文章：该年空态 + 返回有效年份链接（不是全站空态/故障）', async ({
  page,
}) => {
  const response = await page.goto('/archive?year=2024', { waitUntil: 'domcontentloaded' });
  expect(response?.status(), '无文章的年份仍是有效页面').toBe(200);

  expect(await articleHrefs(page)).toEqual([]);
  const notice = page
    .locator('main [role="status"], main [role="alert"]')
    .filter({ hasText: /2024 年暂无已发布文章/ })
    .first();
  await expect(notice).toBeVisible();
  await expect(
    notice.getByRole('link', { name: /2026/ }),
    '必须提供返回有效年份（最新年份）的链接',
  ).toBeVisible();
  await expect(page.locator('main'), '不得把年份空态伪装成全站空归档').not.toContainText(
    '暂无归档文章',
  );
});
