// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { clearPbResponseCache } from '../../lib/pb-cache';
import { PUBLIC_STATIC_PATHS, GET as getPagesSitemap } from '../sitemap-pages.xml';
import {
  SITEMAP_FETCH_TIMEOUT_MS,
  SITEMAP_POSTS_PER_PAGE,
  GET as getPostsSitemap,
  fetchPublishedSitemapPosts,
} from '../sitemap-posts.xml';
import { GET as getSitemapIndex } from '../sitemap-index.xml';

/**
 * R4 · 动态 sitemap（`astro/src/pages/sitemap-*.xml.ts`）行为契约。
 *
 * 为什么是行为测试而不是「读源码找字符串」：
 * - sitemap 的唯一价值是爬虫真的拿到**合法 XML + 正确 URL 集合**，所以这里直接调用
 *   Astro endpoint 的 `GET`，解析真实响应字节（JSDOM XML 解析器会暴露非法 XML）；
 * - PocketBase 用可注入的 `globalThis.fetch` 替代：既能造出「跨页 501 篇」「0 篇」
 *   「500/网络错误」这些状态，又完全不连生产；
 * - 失败必须 fail-closed：只要任一分页取数失败就整体 503，绝不把「取到一半」或
 *   「空列表」当 200 地图发布出去（旧实现的 200 空地图会让搜索引擎删掉已收录页面）。
 *
 * 静态残骸遮蔽（`astro/dist/client/sitemap-*.xml` 被 Caddy `file_server` 直出）属于
 * 部署契约，这里用源码/配置文本断言锁住，浏览器层由 e2e/sci-fi-site 覆盖。
 */

const SITE = new URL('https://example.com');
const ORIGIN = 'https://example.com';

const EXCLUDED_PATH_PATTERNS = [
  '/offline/',
  '/blocked/',
  '/reset-password/',
  '/forgot-password/',
  '/login/',
  '/register/',
  '/verify-email/',
  '/confirm-email-change/',
  '/admin/',
  '/posts/demo/',
  '/account/',
];

interface PBPost {
  id: string;
  slug: string;
  updated?: string;
  published_at?: string;
}

function makePosts(count: number, offset = 0): PBPost[] {
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + offset + 1).padStart(4, '0');
    return {
      id: `post-${n}`,
      slug: `post-${n}`,
      published_at: '2026-11-01 08:00:00.000Z',
      updated: '2026-11-02 09:30:00.000Z',
    };
  });
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function stubFetch(handler: (url: string, init: RequestInit | undefined, call: number) => Promise<Response>) {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init, calls.length);
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function postsPage(items: PBPost[], page: number, perPage = SITEMAP_POSTS_PER_PAGE): Response {
  return jsonResponse({
    page,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items,
  });
}

function asEndpointContext(site: URL | undefined = SITE) {
  return { site } as unknown as Parameters<typeof getPostsSitemap>[0];
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 真实 XML 解析：JSDOM 在 `application/xml` 下遇到非法 XML 会产出 `parsererror`。 */
function parseXml(xml: string): Document {
  const dom = new JSDOM(xml, { contentType: 'application/xml' });
  const document = dom.window.document;
  expect(document.querySelector('parsererror')).toBeNull();
  return document;
}

/** 取出全部 `<loc>`（sitemapindex 与 urlset 同名，单文件不会混用）。 */
function xmlLocs(xml: string): string[] {
  const document = parseXml(xml);
  return Array.from(document.querySelectorAll('loc')).map((node) => node.textContent ?? '');
}

async function callGet(
  handler: (context: ReturnType<typeof asEndpointContext>) => Response | Promise<Response>,
  site: URL | undefined = SITE,
): Promise<Response> {
  return handler(asEndpointContext(site));
}

async function bodyOf(response: Response): Promise<string> {
  return response.text();
}

beforeEach(() => {
  clearPbResponseCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearPbResponseCache();
});

describe('sitemap-pages.xml · 显式公开内容白名单', () => {
  it('只输出白名单静态路由，且都是 site 下的绝对 URL', async () => {
    const { mock } = stubFetch(async () => jsonResponse({ items: [] }));

    const response = await callGet(getPagesSitemap);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/xml');

    const xml = await bodyOf(response);
    const locs = xmlLocs(xml);
    expect(locs).toEqual(PUBLIC_STATIC_PATHS.map((path) => new URL(path, ORIGIN).href));
    expect(locs).toEqual(
      expect.arrayContaining([
        `${ORIGIN}/`,
        `${ORIGIN}/posts/`,
        `${ORIGIN}/tags/`,
        `${ORIGIN}/archive/`,
        `${ORIGIN}/about/`,
        `${ORIGIN}/links/`,
        `${ORIGIN}/gallery/`,
        `${ORIGIN}/guestbook/`,
        `${ORIGIN}/projects/`,
        `${ORIGIN}/subscribe/`,
        `${ORIGIN}/status/`,
        `${ORIGIN}/stats/`,
      ]),
    );

    // 静态白名单不含任何账号流程 / 离线 / 演示 / 后台路径。
    for (const loc of locs) {
      for (const excluded of EXCLUDED_PATH_PATTERNS) {
        expect(loc).not.toContain(excluded);
      }
    }

    // 静态子地图不依赖 PocketBase。
    expect(mock).not.toHaveBeenCalled();
  });

  it('短 TTL 可缓存（不是 no-store，也不是 immutable）', async () => {
    stubFetch(async () => jsonResponse({ items: [] }));
    const response = await callGet(getPagesSitemap);
    const cacheControl = response.headers.get('cache-control') ?? '';
    expect(cacheControl).toMatch(/max-age=(\d+)/);
    expect(Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? '0')).toBeGreaterThan(0);
    expect(Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? '0')).toBeLessThanOrEqual(300);
    expect(cacheControl).not.toContain('immutable');
  });
});

describe('sitemap-posts.xml · 全部已发布文章', () => {
  it('分页遍历 PB 直到最后一页，输出每篇文章的规范 URL', async () => {
    const firstPage = makePosts(SITEMAP_POSTS_PER_PAGE);
    const secondPage = makePosts(1, SITEMAP_POSTS_PER_PAGE);
    const { mock, calls } = stubFetch(async (url) => {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return page === 1 ? postsPage(firstPage, 1) : postsPage(secondPage, 2);
    });

    const response = await callGet(getPostsSitemap);
    expect(response.status).toBe(200);

    const locs = xmlLocs(await bodyOf(response));
    expect(locs).toHaveLength(SITEMAP_POSTS_PER_PAGE + 1);
    expect(locs).toContain(`${ORIGIN}/posts/post-0001`);
    expect(locs).toContain(`${ORIGIN}/posts/post-0501`);
    expect(new Set(locs).size).toBe(locs.length);

    // 公开过滤 + 分页参数：漏掉 published 会把草稿/归档混进地图（夹具同理）。
    expect(mock).toHaveBeenCalledTimes(2);
    for (const call of calls) {
      const params = new URL(call.url).searchParams;
      expect(params.get('filter')).toContain('status="published"');
      expect(params.get('perPage')).toBe(String(SITEMAP_POSTS_PER_PAGE));
    }
    expect(calls.map((call) => new URL(call.url).searchParams.get('page'))).toEqual(['1', '2']);
  });

  it('lastmod 取 updated，缺失时回退 published_at，非法日期则省略', async () => {
    stubFetch(async () =>
      jsonResponse({
        page: 1,
        perPage: SITEMAP_POSTS_PER_PAGE,
        totalItems: 3,
        totalPages: 1,
        items: [
          { id: 'a', slug: 'with-updated', updated: '2026-11-02 09:30:00.000Z', published_at: '2026-11-01 08:00:00.000Z' },
          { id: 'b', slug: 'published-only', published_at: '2026-10-01 08:00:00.000Z' },
          { id: 'c', slug: 'no-date', updated: 'not-a-date' },
        ],
      }),
    );

    const xml = await bodyOf(await callGet(getPostsSitemap));
    const document = parseXml(xml);

    const entry = (slug: string) => {
      const loc = Array.from(document.querySelectorAll('url')).find((url) =>
        (url.querySelector('loc')?.textContent ?? '').endsWith(`/posts/${slug}`),
      );
      return loc?.querySelector('lastmod')?.textContent ?? null;
    };

    expect(entry('with-updated')).toBe('2026-11-02T09:30:00.000Z');
    expect(entry('published-only')).toBe('2026-10-01T08:00:00.000Z');
    expect(entry('no-date')).toBeNull();
  });

  it('XML 转义 slug 中的 & 与引号', async () => {
    stubFetch(async () =>
      jsonResponse({
        page: 1,
        perPage: SITEMAP_POSTS_PER_PAGE,
        totalItems: 1,
        totalPages: 1,
        items: [{ id: 'x', slug: "a&b'c", published_at: '2026-11-01 08:00:00.000Z' }],
      }),
    );

    const xml = await bodyOf(await callGet(getPostsSitemap));
    expect(xml).toContain('&amp;');
    expect(xml).not.toContain("a&b'c");

    const [loc] = xmlLocs(xml);
    expect(decodeXmlText(loc)).toBe(`${ORIGIN}/posts/a&b'c`);
  });

  it('PB 网络失败返回 503 + no-store，绝不是 200 空地图', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const response = await callGet(getPostsSitemap);
    expect(response.status).toBe(503);
    const cacheControl = response.headers.get('cache-control') ?? '';
    expect(cacheControl).toContain('no-store');
    expect(response.headers.get('retry-after')).toBeTruthy();
    const body = await bodyOf(response);
    expect(body).not.toContain('<urlset');
    expect(body).not.toContain('<loc>');
  });

  it('PB 非 2xx 同样返回 503（不把错误响应当空数据）', async () => {
    stubFetch(async () => new Response('upstream error', { status: 500 }));

    const response = await callGet(getPostsSitemap);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await bodyOf(response)).not.toContain('<loc>');
  });

  it('后续分页失败时整体 503，不输出部分地图', async () => {
    const firstPage = makePosts(SITEMAP_POSTS_PER_PAGE);
    stubFetch(async (url) => {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return page === 1 ? postsPage(firstPage, 1) : new Response('boom', { status: 502 });
    });

    const response = await callGet(getPostsSitemap);
    expect(response.status).toBe(503);
    const body = await bodyOf(response);
    expect(body).not.toContain('<loc>');
    expect(body).not.toContain('post-0001');
  });

  it('失败不进缓存：PB 恢复后下一次请求即返回 200', async () => {
    let attempt = 0;
    stubFetch(async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('fetch failed');
      return jsonResponse({
        page: 1,
        perPage: SITEMAP_POSTS_PER_PAGE,
        totalItems: 1,
        totalPages: 1,
        items: [{ id: 'a', slug: 'recovered', published_at: '2026-11-01 08:00:00.000Z' }],
      });
    });

    expect((await callGet(getPostsSitemap)).status).toBe(503);
    const second = await callGet(getPostsSitemap);
    expect(second.status).toBe(200);
    expect(xmlLocs(await bodyOf(second))).toEqual([`${ORIGIN}/posts/recovered`]);
  });

  it('真实 0 篇已发布文章返回合法空 urlset（200，可缓存）', async () => {
    stubFetch(async () => postsPage([], 1));

    const response = await callGet(getPostsSitemap);
    expect(response.status).toBe(200);
    const cacheControl = response.headers.get('cache-control') ?? '';
    expect(cacheControl).not.toContain('no-store');
    expect(cacheControl).toMatch(/max-age=\d+/);

    const xml = await bodyOf(response);
    const document = parseXml(xml);
    expect(document.querySelector('urlset')).not.toBeNull();
    expect(document.querySelectorAll('url')).toHaveLength(0);
  });

  it('成功结果有界缓存，重复请求不重复打 PB', async () => {
    const { mock } = stubFetch(async () =>
      jsonResponse({
        page: 1,
        perPage: SITEMAP_POSTS_PER_PAGE,
        totalItems: 1,
        totalPages: 1,
        items: [{ id: 'a', slug: 'cached', published_at: '2026-11-01 08:00:00.000Z' }],
      }),
    );

    expect((await callGet(getPostsSitemap)).status).toBe(200);
    expect((await callGet(getPostsSitemap)).status).toBe(200);
    expect(mock).toHaveBeenCalledTimes(1);

    const cacheControl = (await callGet(getPostsSitemap)).headers.get('cache-control') ?? '';
    expect(Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? '999')).toBeLessThanOrEqual(300);
  });

  it('发布态生命周期：撤稿/改 slug 后旧 URL 消失，全撤稿变成合法空地图', async () => {
    let items: PBPost[] = [
      { id: 'a', slug: 'old-slug', published_at: '2026-11-01 08:00:00.000Z' },
      { id: 'b', slug: 'kept', published_at: '2026-11-01 07:00:00.000Z' },
    ];
    stubFetch(async () =>
      jsonResponse({ page: 1, perPage: SITEMAP_POSTS_PER_PAGE, totalItems: items.length, totalPages: 1, items }),
    );

    const first = await bodyOf(await callGet(getPostsSitemap));
    expect(first).toContain('/posts/old-slug');
    expect(first).toContain('/posts/kept');

    // 撤稿 + 改 slug：PB 只返回发布态记录；缓存到期（这里显式清空）后地图必须反映最新状态。
    items = [
      { id: 'a', slug: 'new-slug', published_at: '2026-11-01 08:00:00.000Z' },
      { id: 'b', slug: 'kept', published_at: '2026-11-01 07:00:00.000Z' },
    ];
    clearPbResponseCache();
    const second = await bodyOf(await callGet(getPostsSitemap));
    expect(second).not.toContain('/posts/old-slug');
    expect(second).toContain('/posts/new-slug');
    expect(second).toContain('/posts/kept');

    // 全部撤稿：仍是合法 200 空地图（不是 503）——与「PB 故障」严格区分。
    items = [];
    clearPbResponseCache();
    const third = await callGet(getPostsSitemap);
    expect(third.status).toBe(200);
    expect(xmlLocs(await bodyOf(third))).toEqual([]);
  });

  it('PB 请求带 3 秒超时（AbortSignal）', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { calls } = stubFetch(async () =>
      jsonResponse({ page: 1, perPage: SITEMAP_POSTS_PER_PAGE, totalItems: 0, totalPages: 0, items: [] }),
    );

    expect(SITEMAP_FETCH_TIMEOUT_MS).toBe(3000);
    await callGet(getPostsSitemap);
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    timeoutSpy.mockRestore();
  });

  it('取数层可独立注入（fetchPublishedSitemapPosts 返回完整列表，不输出草稿态）', async () => {
    stubFetch(async () =>
      jsonResponse({
        page: 1,
        perPage: SITEMAP_POSTS_PER_PAGE,
        totalItems: 2,
        totalPages: 1,
        items: [
          { id: 'a', slug: 'keep', published_at: '2026-11-01 08:00:00.000Z' },
          { id: 'a-dup', slug: 'keep', published_at: '2026-11-01 08:00:00.000Z' },
        ],
      }),
    );

    const posts = await fetchPublishedSitemapPosts();
    // 同一 slug 只保留一次，避免 PB 并发/翻页期间的数据漂移产出重复 URL。
    expect(posts.map((post) => post.slug)).toEqual(['keep']);
  });
});

describe('sitemap-index.xml · 入口', () => {
  it('同时声明 pages 与 posts 两个子地图（绝对 URL）', async () => {
    stubFetch(async () =>
      jsonResponse({ page: 1, perPage: 1, totalItems: 1, totalPages: 1, items: [{ id: 'a', slug: 'x' }] }),
    );

    const response = await callGet(getSitemapIndex);
    expect(response.status).toBe(200);
    const locs = xmlLocs(await bodyOf(response));
    expect(locs).toEqual([`${ORIGIN}/sitemap-pages.xml`, `${ORIGIN}/sitemap-posts.xml`]);
  });

  it('PB 故障时入口也返回 503 + no-store（不引导爬虫去读空地图）', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const response = await callGet(getSitemapIndex);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await bodyOf(response);
    expect(body).not.toContain('<sitemapindex');
  });

  it('PB 健康但 0 篇已发布文章时仍返回 200 入口', async () => {
    stubFetch(async () =>
      jsonResponse({ page: 1, perPage: 1, totalItems: 0, totalPages: 0, items: [] }),
    );

    const response = await callGet(getSitemapIndex);
    expect(response.status).toBe(200);
  });
});

describe('静态 sitemap 残骸不得遮蔽 SSR 路由', () => {
  const rootUrl = new URL('../../../', import.meta.url);
  const read = (relative: string) => readFileSync(new URL(relative, rootUrl), 'utf8');

  it('构建期 @astrojs/sitemap 集成已移除（不再产出 dist/client/sitemap-*.xml）', () => {
    const config = read('astro.config.mjs');
    // 注释里可以写「为什么移除」，但不能再 import 或调用这个集成。
    expect(config).not.toMatch(/from\s+['"]@astrojs\/sitemap['"]/);
    expect(config).not.toMatch(/^\s*sitemap\s*\(/m);
  });

  it('astro/public 不提供任何静态 sitemap 文件', () => {
    const publicDir = new URL('public/', rootUrl);
    const files = readdirSync(publicDir).filter((name) => /^sitemap.*\.xml$/.test(name));
    expect(files).toEqual([]);
  });

  it('robots.txt 仍公布 /sitemap-index.xml 入口', () => {
    const robots = read('public/robots.txt');
    expect(robots).toMatch(/^Sitemap:\s+\S*\/sitemap-index\.xml$/m);
  });

  it('Caddy 将 sitemap/feed 显式代理到 SSR，静态 file_server 无法抢先', () => {
    const caddyfile = read('../Caddyfile');
    // `handle` 只接受一个匹配器参数：多个路径必须写在命名 path 匹配器里
    // （直接写 `handle /a /b` 会被 caddy validate 拒绝，2026-11-29 实测）。
    expect(caddyfile).toMatch(
      /@ssr_sitemap_and_feed path \/sitemap-index\.xml \/sitemap-\*\.xml \/feed\.xml/,
    );
    const blockStart = caddyfile.search(/handle @ssr_sitemap_and_feed\s*\{/);
    expect(blockStart).toBeGreaterThan(-1);
    // path 匹配器的 handle 在 Caddy 里按路径特异性优先于 catch-all
    // `handle { @existing_file ... file_server }`，因此 /srv 里的静态残骸不会遮蔽 SSR。
    const block = caddyfile.slice(blockStart, blockStart + 800);
    expect(block).toContain('reverse_proxy 10.255.0.1:4321');
  });

  it('旧入口 /sitemap.xml 与 /rss.xml 的 301 兼容跳转仍在 Caddy', () => {
    // 这两条 301 属于边缘路由（Caddy），Astro SSR 本身没有该路径；E2E 只跑 SSR，故在此锁定。
    const caddyfile = read('../Caddyfile');
    expect(caddyfile).toContain('redir /sitemap.xml /sitemap-index.xml 301');
    expect(caddyfile).toContain('redir /rss.xml /feed.xml 301');
  });
});
