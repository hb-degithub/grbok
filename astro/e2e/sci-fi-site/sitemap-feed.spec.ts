/**
 * R4 · sitemap 与 RSS 的浏览器/HTTP 契约（PB 不可达场景）。
 *
 * 验收口径（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R4 +
 * `.superpowers/sdd/briefs/R4-brief.md`）：
 *   1. `/sitemap-pages.xml` 只输出显式公开内容白名单，排除 `/offline/`、`/blocked/`、
 *      `/reset-password/`、`/posts/demo/`、账号流程与后台；
 *   2. PB 故障时 `/sitemap-posts.xml` 与入口 `/sitemap-index.xml` 必须是 `503` +
 *      `Cache-Control: no-store` + `Retry-After`，绝不是 `200` 空地图；
 *   3. `/feed.xml` 同样 503，不是 200 空订阅；
 *   4. 任意页面 `<head>` 都输出 `<link rel="alternate" type="application/rss+xml" href="/feed.xml">`；
 *   5. 旧入口 `/sitemap.xml` 仍 301 到 `/sitemap-index.xml`。
 *
 * XML 合法性用**浏览器自带的 XML 解析器**（Chromium `DOMParser`，`application/xml`）
 * 校验：非法 XML 会产出 `<parsererror>`。不在这里 `import 'jsdom'` —— jsdom 与
 * Playwright 的 ESM 加载器（`@exodus/bytes` 的 fallback require）不兼容，会在收集阶段
 * 直接抛 "module not been linked"；浏览器解析器更贴近爬虫真实拿到的字节。
 *
 * 为什么放在主配置（`playwright.config.ts`）下跑：
 * 主配置把 SSR 的 `PB_SERVER_URL` 指向不监听端口，天然就是「PB 停机」状态，正好验证
 * fail-closed 语义；有数据的 200 路径（文章出现/撤稿消失/0 篇合法）由
 * `src/pages/__tests__/sitemap.test.ts` 的可注入取数层与隔离 PB 验收覆盖，避免浏览器
 * 套件再维护一份 PB 夹具。
 *
 * 运行（推荐，构建 + 私有 dist 副本 + 独立端口）：
 *   cd astro
 *   npx playwright test --config e2e/sci-fi-site/playwright.sitemap-feed.config.ts
 *
 * 本文件同时被主套件收录（`playwright.config.ts` 的 PB 也不可达），因此也能作为
 * 全站回归的一部分运行；主套件下若想只跑本文件：
 *   npx playwright test --config e2e/sci-fi-site/playwright.config.ts sitemap-feed.spec.ts
 */
import { test, expect, type Page } from '@playwright/test';

const PORT = Number(process.env.SCI_FI_E2E_PORT ?? 4338);
const ORIGIN = `http://127.0.0.1:${PORT}`;

/**
 * 只由专属配置运行：本文件断言 `<loc>` 使用构建期 `site`，而专属配置会用
 * `PUBLIC_SITE_URL=http://127.0.0.1:<专属端口>` 构建；主套件的 dist 用默认
 * localhost:4321 构建，绝对域名口径不同。主套件下整体跳过，不制造假失败。
 */
test.skip(process.env.SITEMAP_FEED_E2E !== '1', 'R4 sitemap/RSS 契约只由 playwright.sitemap-feed.config.ts 运行');

/** 与 `src/pages/sitemap-pages.xml.ts` 的白名单同口径（独立复制，避免用实现常量自证）。 */
const PUBLIC_STATIC_PATHS = [
  '/',
  '/posts/',
  '/tags/',
  '/archive/',
  '/about/',
  '/links/',
  '/gallery/',
  '/guestbook/',
  '/projects/',
  '/subscribe/',
  '/status/',
  '/stats/',
] as const;

const FORBIDDEN_PATH_FRAGMENTS = [
  '/offline/',
  '/blocked/',
  '/login/',
  '/register/',
  '/forgot-password/',
  '/reset-password/',
  '/verify-email/',
  '/confirm-email-change/',
  '/account/',
  '/admin/',
  '/posts/demo/',
] as const;

interface ParsedXml {
  parserError: string | null;
  locs: string[];
  itemTitles: string[];
}

/** 用浏览器原生 XML 解析器校验响应字节；非法 XML 会得到 `<parsererror>`。 */
async function parseXml(page: Page, xml: string): Promise<ParsedXml> {
  return page.evaluate((raw) => {
    const document = new DOMParser().parseFromString(raw, 'application/xml');
    const parserError = document.querySelector('parsererror');
    return {
      parserError: parserError ? (parserError.textContent ?? 'parsererror') : null,
      locs: Array.from(document.querySelectorAll('loc')).map((node) => node.textContent ?? ''),
      itemTitles: Array.from(document.querySelectorAll('item > title')).map((node) => node.textContent ?? ''),
    };
  }, xml);
}

test.describe('R4 · sitemap 与 RSS（PB 不可达）', () => {
  test('sitemap-pages.xml 只含公开内容白名单，XML 合法且使用规范域名', async ({ request, page }) => {
    const response = await request.get('/sitemap-pages.xml');
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('application/xml');

    const parsed = await parseXml(page, await response.text());
    expect(parsed.parserError).toBeNull();
    expect(parsed.locs).toEqual(PUBLIC_STATIC_PATHS.map((path) => new URL(path, ORIGIN).href));

    const joined = parsed.locs.join('\n');
    for (const fragment of FORBIDDEN_PATH_FRAGMENTS) {
      expect(joined).not.toContain(fragment);
    }

    // 短 TTL：可被 CDN 缓存，但不能 immutable。
    const cacheControl = response.headers()['cache-control'] ?? '';
    expect(cacheControl).toMatch(/max-age=\d+/);
    expect(cacheControl).not.toContain('immutable');
  });

  test('PB 不可达：sitemap 子地图与入口 503 + no-store（不是 200 空地图）', async ({ request }) => {
    for (const path of ['/sitemap-posts.xml', '/sitemap-index.xml'] as const) {
      const response = await request.get(path);
      expect(response.status(), `${path} 必须 fail-closed`).toBe(503);
      expect(response.headers()['cache-control'] ?? '').toContain('no-store');
      const retryAfter = Number.parseInt(response.headers()['retry-after'] ?? '', 10);
      expect(retryAfter).toBeGreaterThan(0);
      const body = await response.text();
      expect(body).not.toContain('<loc>');
      expect(body).not.toContain('<urlset');
      expect(body).not.toContain('<sitemapindex');
    }
  });

  test('PB 不可达：/feed.xml 返回 503，而不是 200 空订阅', async ({ request }) => {
    const response = await request.get('/feed.xml');
    expect(response.status()).toBe(503);
    expect(response.headers()['cache-control'] ?? '').toContain('no-store');
    expect(Number.parseInt(response.headers()['retry-after'] ?? '', 10)).toBeGreaterThan(0);
    const body = await response.text();
    expect(body).not.toContain('<rss');
    expect(body).not.toContain('<channel>');
  });

  test('公共 <head> 输出 RSS 自动发现与 sitemap 链接', async ({ page }) => {
    const response = await page.goto('/');
    expect(response?.status()).toBe(200);

    const rssLink = page.locator('head link[rel="alternate"][type="application/rss+xml"]');
    await expect(rssLink).toHaveCount(1);
    await expect(rssLink).toHaveAttribute('href', '/feed.xml');
    await expect(rssLink).toHaveAttribute('title', '胡巴的博客 RSS');

    await expect(page.locator('head link[rel="sitemap"]')).toHaveAttribute('href', '/sitemap-index.xml');
  });
});
