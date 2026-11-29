// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { clearPbResponseCache } from '../../lib/pb-cache';
import { GET as getFeed, PB_FETCH_TIMEOUT_MS } from '../feed.xml';

/**
 * R4 · RSS（`/feed.xml`）与 RSS 自动发现的行为契约。
 *
 * 关注三件事（对应 brief 的根因）：
 *   1. PB 故障时必须 503 + `Retry-After` + `no-store`，不能再用 200 空订阅掩盖故障
 *      （阅读器/搜索引擎会把空订阅当成「站点没有任何文章」）；
 *   2. 摘要兜底不能引用没有请求的 `content` 字段（旧实现的兜底永远是空串）；
 *   3. 公共 `<head>` 必须有 `rel="alternate" type="application/rss+xml"` 发现链接。
 *
 * 数据层同样用可注入 `globalThis.fetch`，不连生产 PocketBase。
 */

const SITE = new URL('https://example.com');
const ORIGIN = 'https://example.com';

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

function postsResponse(items: unknown[]): Response {
  return jsonResponse({ page: 1, perPage: 50, totalItems: items.length, totalPages: 1, items });
}

async function callFeed(site: URL | undefined = SITE): Promise<Response> {
  return getFeed({ site } as unknown as Parameters<typeof getFeed>[0]);
}

function parseXml(xml: string): Document {
  const dom = new JSDOM(xml, { contentType: 'application/xml' });
  const document = dom.window.document;
  expect(document.querySelector('parsererror')).toBeNull();
  return document;
}

beforeEach(() => {
  clearPbResponseCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearPbResponseCache();
});

describe('/feed.xml', () => {
  it('PB 故障返回 503 + Retry-After + no-store，且不是 200 空订阅', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const response = await callFeed();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const retryAfter = response.headers.get('retry-after');
    expect(retryAfter).toBeTruthy();
    expect(Number.parseInt(retryAfter as string, 10)).toBeGreaterThan(0);
    const body = await response.text();
    expect(body).not.toContain('<rss');
  });

  it('PB 非 2xx 也返回 503（不把错误当 0 篇）', async () => {
    stubFetch(async () => new Response('nope', { status: 500 }));

    const response = await callFeed();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('PB 健康但 0 篇文章时返回 200 合法空订阅', async () => {
    stubFetch(async () => postsResponse([]));

    const response = await callFeed();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control') ?? '').not.toContain('no-store');

    const xml = await response.text();
    const document = parseXml(xml);
    expect(document.querySelector('rss > channel > title')?.textContent).toContain('胡巴的博客');
    expect(document.querySelectorAll('item')).toHaveLength(0);
    expect(xml).toContain(`${ORIGIN}/feed.xml`);
  });

  it('正常文章输出绝对链接、合法日期与 XML 转义摘要', async () => {
    stubFetch(async () =>
      postsResponse([
        {
          id: 'p1',
          title: '标题 <&> "引号"',
          slug: 'hello-world',
          excerpt: '摘要含 & 与 <tag>',
          published_at: '2026-11-01 08:00:00.000Z',
          updated: '2026-11-02 09:00:00.000Z',
        },
      ]),
    );

    const response = await callFeed();
    expect(response.status).toBe(200);
    const xml = await response.text();
    const document = parseXml(xml);
    const item = document.querySelector('item');
    expect(item?.querySelector('title')?.textContent).toBe('标题 <&> "引号"');
    expect(item?.querySelector('link')?.textContent).toBe(`${ORIGIN}/posts/hello-world`);
    expect(item?.querySelector('guid')?.textContent).toBe(`${ORIGIN}/posts/hello-world`);
    expect(item?.querySelector('description')?.textContent).toBe('摘要含 & 与 <tag>');
    expect(item?.querySelector('pubDate')?.textContent).toMatch(/GMT$/);
  });

  it('摘要缺失时用标题兜底（不再引用未请求的 content 字段）', async () => {
    const { calls } = stubFetch(async () =>
      postsResponse([
        { id: 'p1', title: '只有标题', slug: 'title-only', published_at: '2026-11-01 08:00:00.000Z' },
        { id: 'p2', title: '空摘要', slug: 'empty-excerpt', excerpt: '   ', published_at: '2026-11-01 07:00:00.000Z' },
      ]),
    );

    const response = await callFeed();
    expect(response.status).toBe(200);

    const document = parseXml(await response.text());
    const descriptions = Array.from(document.querySelectorAll('item > description')).map(
      (node) => node.textContent ?? '',
    );
    expect(descriptions).toHaveLength(2);
    for (const description of descriptions) {
      expect(description.trim()).not.toBe('');
      expect(description.trim()).not.toBe('undefined');
    }
    expect(descriptions).toContain('只有标题');

    // 公开过滤必须在请求里；否则草稿会出现在 feed。
    expect(calls[0]?.url).toContain('/api/collections/posts/records');
    expect(decodeURIComponent(calls[0]?.url ?? '')).toMatch(/status\s*=\s*["']published["']/);
  });

  it('PB 请求带 3 秒超时（AbortSignal.timeout(3000)）', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { calls } = stubFetch(async () => postsResponse([]));

    expect(PB_FETCH_TIMEOUT_MS).toBe(3000);
    await callFeed();
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    timeoutSpy.mockRestore();
  });

  it('失败不进缓存：PB 恢复后立即 200', async () => {
    let attempt = 0;
    stubFetch(async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('fetch failed');
      return postsResponse([
        { id: 'p1', title: '恢复了', slug: 'back', excerpt: '摘要', published_at: '2026-11-01 08:00:00.000Z' },
      ]);
    });

    expect((await callFeed()).status).toBe(503);
    const second = await callFeed();
    expect(second.status).toBe(200);
    expect(await second.text()).toContain('/posts/back');
  });

  it('成功结果有界缓存（60–300s），不把 503 缓存成 200', async () => {
    const { mock } = stubFetch(async () => postsResponse([]));
    expect((await callFeed()).status).toBe(200);
    expect((await callFeed()).status).toBe(200);
    expect(mock).toHaveBeenCalledTimes(1);
    const cacheControl = (await callFeed()).headers.get('cache-control') ?? '';
    const maxAge = Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? '0');
    expect(maxAge).toBeGreaterThanOrEqual(60);
    expect(maxAge).toBeLessThanOrEqual(300);
  });
});

describe('RSS 自动发现', () => {
  const readSource = (relative: string) =>
    readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');

  it('BaseLayout 公共 <head> 输出 rel="alternate" RSS 发现链接', () => {
    const layout = readSource('layouts/BaseLayout.astro');
    expect(layout).toMatch(
      /<link\b[^>]*rel="alternate"[^>]*type="application\/rss\+xml"[^>]*href="\/feed\.xml"[^>]*\/>/,
    );
    expect(layout).toMatch(/<link\b[^>]*rel="alternate"[^>]*title="[^"]*RSS"[^>]*/);
    expect(layout).toContain('<link rel="sitemap" href="/sitemap-index.xml" />');
  });
});
