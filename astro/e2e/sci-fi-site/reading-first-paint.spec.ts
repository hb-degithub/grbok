/**
 * R1 · 文章标题与正文首帧可见（回归：SSR 首帧被 ScrollReveal 的 opacity:0 包住）。
 *
 * 验收口径（docs/superpowers/plans/2026-11-28-reader-experience-and-release.md §R1）：
 * - 关闭 JS、客户端脚本未加载（水合永不发生）、有水合、prefers-reduced-motion
 *   四种场景下，标题 / 作者+日期 / 返回链接 / 正文 / 文末导航都必须“首帧可读”；
 * - “可读”不能只用 DOM 存在或 Playwright 的 `toBeVisible()` 判定：后者**忽略
 *   opacity**，父容器 opacity:0 时仍然算 visible。因此这里对每个目标元素取
 *   `getComputedStyle(el).opacity`，并沿 `parentElement` 一路校验到 `<body>`，
 *   任何一层 opacity 为 0（或 visibility:hidden / display:none）即判失败。
 *
 * 数据：复用 reading-populated 的 SSR PocketBase 夹具（posts / public authors），
 * 由本文件专属的 playwright.reading-first-paint.config.ts 拉起，避免改动其它
 * 任务的 spec/config。浏览器侧只 mock 集合接口，保证有水合的场景稳定。
 *
 * 水合判据（R1 复审修正）：
 * - `astro-island` 在 SSR HTML 中就已经存在（带 `ssr` 属性），所以“数量 > 0”
 *   是纯 SSR 就能满足的假阳性，不能当作“已水合”；
 * - Astro 在 island 水合**完成后**才移除 `ssr` 属性并派发 `astro:hydrate`。
 *   因此本文件注入 hydration 探针，并等待 `article astro-island:not([ssr])`
 *   出现后才做水合后断言；“脚本阻断”场景同时反向验证这两个判据不会被 SSR 满足。
 */
import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installStorage } from './fixtures';

/**
 * 本文件需要「真实已发布文章」的 SSR 夹具。主套件（playwright.config.ts）故意把
 * SSR 的 PB 指向不监听端口，只覆盖 404 分支；在那里跑本文件只会拿到 404，
 * 属于环境缺失而非产品回归。因此只有专属配置会在进程内设置 R1_FIRST_PAINT=1，
 * 主套件下整文件跳过，不做假失败。
 */
test.skip(
  process.env.R1_FIRST_PAINT !== '1',
  'R1 首帧用例仅由 e2e/sci-fi-site/playwright.reading-first-paint.config.ts 运行（需要已发布文章夹具）',
);

interface FixtureDataset {
  author: { id: string; name: string; avatar: string };
  publishedPost: {
    id: string;
    title: string;
    slug: string;
    excerpt: string;
    content: string;
    published_at: string;
  };
}

const DATASET: FixtureDataset = JSON.parse(
  readFileSync(fileURLToPath(new URL('./reading-populated-dataset.json', import.meta.url)), 'utf8'),
);

const POST_URL = `/posts/${DATASET.publishedPost.slug}`;
const AUTHOR = DATASET.author;

/** 元素自身 → body 的可见性快照。 */
interface ChainEntry {
  node: string;
  opacity: string;
  visibility: string;
  display: string;
}

/**
 * 断言元素在第一帧真的“看得见”：
 *   1. 恰好命中 1 个节点、有非零布局盒；
 *   2. 自身到 <body> 整条祖先链 opacity > 0、visibility !== hidden、display !== none。
 * 祖先链里任一层的 opacity:0 都会让文字实际不可见，这正是本用例要抓的缺陷。
 */
async function expectReadable(locator: Locator, label: string) {
  await expect(locator, `${label}：首个 SSR HTML 里没有唯一节点`).toHaveCount(1);
  await expect(locator, `${label}：没有布局盒（display/visibility 已不可见）`).toBeVisible();

  const box = await locator.boundingBox();
  expect(box, `${label}：boundingBox 为 null`).not.toBeNull();
  expect(box!.width, `${label}：宽度为 0`).toBeGreaterThan(0);
  expect(box!.height, `${label}：高度为 0`).toBeGreaterThan(0);

  const chain: ChainEntry[] = await locator.evaluate((el: Element) => {
    const entries: ChainEntry[] = [];
    let current: Element | null = el;
    while (current) {
      const style = getComputedStyle(current);
      const id = current.id ? `#${current.id}` : '';
      const cls =
        typeof current.className === 'string' && current.className.trim()
          ? `.${current.className.trim().split(/\s+/).slice(0, 2).join('.')}`
          : '';
      entries.push({
        node: current === document.body ? 'body' : `${current.tagName.toLowerCase()}${id}${cls}`,
        opacity: style.opacity,
        visibility: style.visibility,
        display: style.display,
      });
      if (current === document.body) break;
      current = current.parentElement;
    }
    return entries;
  });

  expect(chain.length, `${label}：祖先链没有走到 <body>`).toBeGreaterThan(0);
  expect(chain[chain.length - 1]!.node, `${label}：祖先链应终止于 body`).toBe('body');

  for (const entry of chain) {
    expect(
      Number(entry.opacity),
      `${label}：祖先 ${entry.node} computed opacity=${entry.opacity}（整条链必须 > 0）`,
    ).toBeGreaterThan(0);
    expect(entry.visibility, `${label}：祖先 ${entry.node} visibility=${entry.visibility}`).not.toBe(
      'hidden',
    );
    expect(entry.display, `${label}：祖先 ${entry.node} display=${entry.display}`).not.toBe('none');
  }
}

/** 首屏 + 文末导航的五个可读目标（R1 验收清单）。 */
async function expectArticleReadable(page: Page) {
  const hero = page.locator('header.post-hero');
  const title = hero.locator('h1.post-title');
  const author = hero.getByText(AUTHOR.name, { exact: true });
  const date = hero.locator('time');
  const topBackLink = page.getByRole('link', { name: '返回文章列表' }).first();
  const body = page.locator('.reveal-content p').first();
  const footerNav = page.getByRole('navigation', { name: '文章导航' });
  const footerBack = footerNav.getByRole('link', { name: '返回文章列表' });
  const footerHome = footerNav.getByRole('link', { name: '返回首页' });

  // 内容正确性：确实是 SSR 取到的已发布文章，而不是空壳。
  await expect(title).toHaveText(DATASET.publishedPost.title);
  await expect(date).toHaveText(/2026年11月1日/);
  await expect(topBackLink).toHaveAttribute('href', '/posts');
  await expect(body).toContainText('SSR 在请求时真实取数并渲染');
  await expect(footerNav).toHaveCount(1);
  await expect(footerBack).toHaveAttribute('href', '/posts');
  await expect(footerHome).toHaveAttribute('href', '/');

  await expectReadable(title, '文章标题');
  await expectReadable(author, '作者名');
  await expectReadable(date, '发布日期');
  await expectReadable(topBackLink, '顶部返回链接');
  await expectReadable(body, '正文首段');
  await expectReadable(footerBack, '文末导航·返回文章列表');
  await expectReadable(footerHome, '文末导航·返回首页');
}

/* ------------------------------------------------------------------ */
/* 水合证据：注入探针 + Astro 的 ssr 属性移除（两者都只有客户端 JS 能触发） */
/* ------------------------------------------------------------------ */

interface HydrationProbeWindow extends Window {
  __r1HydrationProbe?: { hydratedIslands: number };
}

/**
 * 在页面脚本之前注入水合探针。
 *
 * Astro 的 `<astro-island>` 在水合完成后派发非冒泡的 `astro:hydrate` 事件，
 * 这里用捕获阶段监听 document 即可收到；没有客户端 JS（或脚本被阻断）时，
 * 探针计数永远为 0。该探针不向产品暴露任何 API，只存在于测试页面上下文。
 */
async function installHydrationProbe(page: Page) {
  await page.addInitScript(() => {
    const probe = { hydratedIslands: 0 };
    (window as unknown as { __r1HydrationProbe: typeof probe }).__r1HydrationProbe = probe;
    document.addEventListener(
      'astro:hydrate',
      () => {
        probe.hydratedIslands += 1;
      },
      { capture: true },
    );
  });
}

const HYDRATION_TIMEOUT = 20_000;

/**
 * 等到客户端水合真的发生后再做“水合后”断言。
 *
 * 三个判据缺一不可：
 *   1. SSR 响应确实包含未水合的 `astro-island[ssr]` —— 证明第 3 条不是 SSR 自带的；
 *   2. 注入探针（`astro:hydrate` 捕获）计数 > 0 —— 证明客户端 JS 执行并完成了水合；
 *   3. 文章区域出现 `astro-island:not([ssr])` —— Astro 水合完成的官方标志。
 */
async function expectHydrated(page: Page, ssrHtml: string) {
  expect(
    ssrHtml,
    'SSR HTML 中必须存在带 ssr 属性的 astro-island，否则无法证明后续判据不是 SSR 假阳性',
  ).toMatch(/<astro-island[^>]*\bssr\b/);

  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (window as unknown as HydrationProbeWindow).__r1HydrationProbe?.hydratedIslands ?? 0,
        ),
      {
        timeout: HYDRATION_TIMEOUT,
        message:
          '客户端水合未发生：注入的 astro:hydrate 探针始终为 0（SSR 自身的 astro-island 不计入）',
      },
    )
    .toBeGreaterThan(0);

  await expect
    .poll(() => page.locator('article astro-island:not([ssr])').count(), {
      timeout: HYDRATION_TIMEOUT,
      message: '文章区域始终没有完成水合的 astro-island（ssr 属性未被移除）',
    })
    .toBeGreaterThan(0);
}

/* ------------------------------------------------------------------ */
/* 浏览器侧集合接口 mock（仅“有水合”场景需要；不拦 SSR 取数）           */
/* ------------------------------------------------------------------ */

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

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

function listBody(items: unknown[], perPage = 20) {
  return {
    page: 1,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items,
  };
}

/** 只 mock 浏览器侧集合读接口，避免水合后的 PB 请求 404 噪声；SSR 走真实夹具。 */
async function mockBrowserCollections(page: Page) {
  await page.route(/\/api\/collections\/[^/]+\/records(\?.*)?$/, (route) =>
    fulfillJson(route, listBody([])),
  );
  await page.route(/\/api\/public\/(status|ping|protection)(\?.*)?$/, (route) =>
    fulfillJson(route, {}),
  );
}

/* ------------------------------------------------------------------ */
/* 场景一：完全关闭 JS（计划要求的核心场景）                            */
/* ------------------------------------------------------------------ */

test.describe('@reading-first-paint R1 关闭 JS', () => {
  test.use({ javaScriptEnabled: false });

  test('R1 无 JS：标题/元信息/返回链接/正文/文末导航首帧即可读', async ({ page }) => {
    const response = await page.goto(POST_URL, { waitUntil: 'domcontentloaded' });
    expect(response?.status(), '已发布文章 SSR 应返回 200').toBe(200);
    await expectArticleReadable(page);
  });
});

/* ------------------------------------------------------------------ */
/* 场景二：客户端脚本加载失败（等价于水合永不发生 / 慢网首帧）          */
/* ------------------------------------------------------------------ */

test.describe('@reading-first-paint R1 客户端脚本未就绪', () => {
  test.use({ javaScriptEnabled: true });

  test('R1 脚本加载失败：水合永不发生，SSR 首帧仍可读', async ({ page }) => {
    // 阻断全部客户端 chunk（含 Astro island hydration），页面停留在纯 SSR 首帧。
    await page.route('**/_astro/**', (route) => route.abort());
    const response = await page.goto(POST_URL, { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    await expectArticleReadable(page);

    // 反向对照：SSR HTML 里的 astro-island[ssr] 本身就让“数量 > 0”成立，
    // 因此旧判据无法证明水合；水合完成才会移除 ssr 属性。
    await page.waitForLoadState('load');
    await expect(page.locator('astro-island').first()).toBeAttached();
    expect(
      await page.locator('astro-island').count(),
      'SSR HTML 本身就包含 astro-island，不能用水合探针之外的存在性判定水合',
    ).toBeGreaterThan(0);
    expect(
      await page.locator('astro-island:not([ssr])').count(),
      '客户端脚本被阻断时不得有任何 astro-island 完成水合（ssr 属性应保留）',
    ).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 场景三：正常水合（JS 打开）：首帧可读，水合前后不隐藏、不吃掉位置     */
/* ------------------------------------------------------------------ */

test.describe('@reading-first-paint R1 正常水合', () => {
  test.use({ javaScriptEnabled: true });

  test('R1 有水合：首帧可读，水合前后标题可见且位置不跳动', async ({ page }) => {
    await installHydrationProbe(page);
    await mockBrowserCollections(page);
    await installStorage(page, 'light');

    const response = await page.goto(POST_URL, { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    const ssrHtml = await response!.text();

    const title = page.locator('header.post-hero h1.post-title');
    // 首帧（水合可能尚未完成）：标题必须已经可读。
    await expectReadable(title, '文章标题（首帧）');
    const firstPaint = await title.boundingBox();

    // 真正等到水合完成（而非 SSR 就有的 astro-island 元素数量）再测一次：
    // 绝不允许水合把标题重新藏起来或整段跳位。
    await page.waitForLoadState('load');
    await expectHydrated(page, ssrHtml);
    await page.waitForTimeout(1200);

    await expectArticleReadable(page);

    // 交互岛（点赞/收藏）必须自己就是顶层 astro-island：嵌套时它要等外层
    // 装饰岛水合后才可用（R1 复审）。这里的判据看真实 SSR DOM 结构，
    // 不依赖字符串契约，改再多的样式也不会误伤。
    await expect(page.getByRole('button', { name: '收藏', exact: true })).toHaveCount(1);
    const nestedIslandCount = await page
      .locator('article astro-island')
      .evaluateAll((islands) =>
        islands.filter((island) => island.parentElement?.closest('astro-island')).length,
      );
    expect(
      nestedIslandCount,
      '文章区域存在嵌套 astro-island：内层交互岛（点赞/收藏）会被外层装饰岛的水合拖住',
    ).toBe(0);

    const afterHydration = await title.boundingBox();
    expect(afterHydration, '标题在首帧后有布局盒').not.toBeNull();
    expect(
      Math.abs(afterHydration!.y - firstPaint!.y),
      `标题水合前后 Y 位移 ${Math.abs(afterHydration!.y - firstPaint!.y)}px（CLS 退化）`,
    ).toBeLessThanOrEqual(2);
  });
});

/* ------------------------------------------------------------------ */
/* 场景四：prefers-reduced-motion: reduce                               */
/* ------------------------------------------------------------------ */

test.describe('@reading-first-paint R1 reduced-motion', () => {
  test.use({ javaScriptEnabled: true });

  test('R1 reduced-motion：首帧与水合后均无 opacity:0 祖先', async ({ page }) => {
    await installHydrationProbe(page);
    await mockBrowserCollections(page);
    await installStorage(page, 'light');
    await page.emulateMedia({ reducedMotion: 'reduce' });

    const response = await page.goto(POST_URL, { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    const ssrHtml = await response!.text();

    const reduceMatches = await page.evaluate(
      () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
    expect(reduceMatches, 'reduced-motion 媒体查询未生效').toBe(true);

    const title = page.locator('header.post-hero h1.post-title');
    await expectReadable(title, '文章标题（reduced-motion 首帧）');
    const firstPaint = await title.boundingBox();

    // 用例名声称「水合后」：必须真的等到水合（探针 + ssr 属性移除），
    // 不能用固定 1200ms 的 sleep 假装水合已经发生。
    await page.waitForLoadState('load');
    await expectHydrated(page, ssrHtml);
    await page.waitForTimeout(1200);

    await expectArticleReadable(page);
    const after = await title.boundingBox();
    expect(Math.abs(after!.y - firstPaint!.y)).toBeLessThanOrEqual(2);
  });
});
