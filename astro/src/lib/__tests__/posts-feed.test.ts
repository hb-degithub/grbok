// @vitest-environment node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { clearPbResponseCache } from '../pb-cache';
import {
  LIST_FEED_PER_PAGE,
  buildFeedQueryKey,
  fetchPostFeed,
  fetchTag,
  normalizeFeedPage,
} from '../posts-feed';

/**
 * R2 行为测试 · 服务端列表取数（`astro/src/lib/posts-feed.ts`）。
 *
 * R2 的浏览器验收只覆盖 `/posts/`（16 条）。首页 6 篇由真实 E2E 覆盖；
 * `/tags/[slug]` 的 12 篇在这里用真实的 Node HTTP 夹具验证同一条取数路径：
 *   - `status = "published"` 公开过滤（夹具只在缺这个条件时混入草稿）；
 *   - `-published_at,-id` 稳定排序与 page/perPage 真实分页；
 *   - tags → post_tags → posts 关系（标签不存在 / 无关联文章 = 真空态，不是故障）；
 *   - 正文 `content` 投影掉、`contentLength` 保留（首份 HTML 不塞正文）；
 *   - 失败带 `error` 返回、失败不进缓存（重试能真的成功）；
 *   - `queryKey` 与 PostList 的本地镜像逐字一致（锁定格式）。
 *
 * 另用静态接线断言确认三个页面真的把 `initialFeed` 交给了 PostList：
 * Astro 页面在模块顶层取数，无法在 jsdom 里直接渲染，这里只读源码文本。
 */

const publishedPost = (index: number) => {
  const n = String(index).padStart(2, '0');
  return {
    id: `p-${n}`,
    title: `夹具文章 ${n}`,
    slug: `post-${n}`,
    content: `正文 ${n} `.repeat(120),
    excerpt: `摘要 ${n}`,
    cover: '',
    status: 'published',
    author: 'user-1',
    published_at: `2026-11-${String(26 - index).padStart(2, '0')} 12:00:00.000Z`,
    views: index,
    created: '2026-11-01 00:00:00.000Z',
    updated: '2026-11-01 00:00:00.000Z',
  };
};

const PUBLISHED = Array.from({ length: 25 }, (_, i) => publishedPost(i + 1));
const DRAFT = {
  ...publishedPost(99),
  id: 'p-draft',
  title: 'DRAFT_TITLE_SENTINEL',
  slug: 'draft-sentinel',
  content: 'DRAFT_BODY_SENTINEL',
  status: 'draft',
};

/**
 * 大标签关联的旧文章（70 篇）：验证「标签关系文章很多时必须分批，不能拼成
 * 一个超长 URL」。日期统一早于 PUBLISHED，于是它们只出现在大标签自己的结果里。
 */
const LEGACY = Array.from({ length: 70 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  return {
    ...publishedPost(200 + index),
    id: `b-${n}`,
    title: `历史文章 ${n}`,
    slug: `legacy-${n}`,
    published_at: '2026-10-01 00:00:00.000Z',
  };
});
const ALL_PUBLISHED = [...PUBLISHED, ...LEGACY];

const TAG = { id: 'tag-1', name: '轨道日志', slug: 'orbital-log', description: '' };
const EMPTY_TAG = { id: 'tag-empty', name: '空标签', slug: 'empty-tag', description: '' };
const BIG_TAG = { id: 'tag-big', name: '大标签', slug: 'big-tag', description: '' };
/** 13 篇关联文章：12/页 ⇒ 2 页（与 `/tags/[slug]` 的 12 口径一致）。 */
const TAG_RELATIONS = PUBLISHED.slice(0, 13).map((post, index) => ({
  id: `rel-${index + 1}`,
  post_id: post.id,
  tag_id: TAG.id,
}));
/** 70 篇关联文章：超过单次 OR 条件上限，必须分批取数后再合并分页。 */
const BIG_TAG_RELATIONS = LEGACY.map((post, index) => ({
  id: `big-rel-${index + 1}`,
  post_id: post.id,
  tag_id: BIG_TAG.id,
}));

interface RecordedRequest {
  pathname: string;
  search: string;
  params: URLSearchParams;
}

const requests: RecordedRequest[] = [];
let failPostsOnce = false;
let failTagsOnce = false;
let server: ReturnType<typeof createServer>;
let origin = '';

function respond(res: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

/** 与 PocketBase page 语义一致：越界页 items=[] + 真实 totalPages。 */
function pageResponse<T>(items: T[], page: number, perPage: number) {
  return {
    page,
    perPage,
    totalItems: items.length,
    totalPages: items.length ? Math.max(1, Math.ceil(items.length / perPage)) : 0,
    items: items.slice((page - 1) * perPage, page * perPage),
  };
}

function positiveInt(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 夹具只模拟 `-published_at,-id` 这一种稳定排序。 */
function sortPublished(items: typeof PUBLISHED) {
  return [...items].sort((left, right) => {
    if (left.published_at !== right.published_at) {
      return left.published_at < right.published_at ? 1 : -1;
    }
    return left.id < right.id ? 1 : -1;
  });
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', origin);
  const params = url.searchParams;
  requests.push({ pathname: url.pathname, search: url.search, params });

  if (url.pathname === '/api/collections/tags/records') {
    if (failTagsOnce) {
      failTagsOnce = false;
      respond(res, { code: 503, message: 'injected tags failure' }, 503);
      return;
    }
    const filter = params.get('filter') ?? '';
    const wanted = filter.match(/slug\s*=\s*"([^"]*)"/)?.[1];
    const match = [TAG, EMPTY_TAG, BIG_TAG].find((tag) => tag.slug === wanted);
    respond(res, { page: 1, perPage: 1, totalItems: match ? 1 : 0, totalPages: match ? 1 : 0, items: match ? [match] : [] });
    return;
  }

  if (url.pathname === '/api/collections/post_tags/records') {
    const filter = params.get('filter') ?? '';
    const tagId = filter.match(/tag_id\s*=\s*"([^"]*)"/)?.[1];
    const pool =
      tagId === TAG.id ? TAG_RELATIONS : tagId === BIG_TAG.id ? BIG_TAG_RELATIONS : [];
    respond(res, pageResponse(pool, positiveInt(params.get('page'), 1), positiveInt(params.get('perPage'), 20)));
    return;
  }

  if (url.pathname === '/api/collections/posts/records') {
    if (failPostsOnce) {
      failPostsOnce = false;
      respond(res, { code: 503, message: 'injected posts list failure' }, 503);
      return;
    }

    const filter = params.get('filter') ?? '';
    // 真实 PocketBase 0.22.48 不支持 `id in "a,b"`（返回 400）。夹具如实拒绝这种写法，
    // 避免「用夹具自造语法」把服务端 400 掩盖成通过。
    if (/id\s+in\s*"/.test(filter)) {
      respond(res, { code: 400, message: 'invalid filter: unsupported `in` operator' }, 400);
      return;
    }

    // 与 R2 夹具同一防伪口径：漏掉 status="published" 时草稿会混进结果。
    const publishedOnly = /status\s*=\s*"published"/.test(filter);
    let pool = publishedOnly ? [...ALL_PUBLISHED] : [...ALL_PUBLISHED, DRAFT];

    // PB 0.22 的等价写法：括号 OR —— `(id="a" || id="b" || ...)`。
    const orIds = [...filter.matchAll(/\bid\s*=\s*"([^"]*)"/g)]
      .map((match) => match[1])
      .filter((id): id is string => Boolean(id));
    if (orIds.length > 0) {
      const allowed = new Set(orIds);
      pool = pool.filter((post) => allowed.has(post.id));
    }

    const sorted = sortPublished(pool);
    respond(
      res,
      pageResponse(sorted, positiveInt(params.get('page'), 1), positiveInt(params.get('perPage'), 20)),
    );
    return;
  }

  respond(res, { code: 404, message: `no route for ${url.pathname}` }, 404);
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address unavailable');
  origin = `http://127.0.0.1:${address.port}`;
  // pbBaseUrl() 在服务端优先读运行时 PB_SERVER_URL（回环直连）。
  process.env.PB_SERVER_URL = origin;
});

afterAll(async () => {
  delete process.env.PB_SERVER_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
  failPostsOnce = false;
  failTagsOnce = false;
  clearPbResponseCache();
});

function lastPostsRequest(): RecordedRequest {
  const found = [...requests].reverse().find((entry) => entry.pathname === '/api/collections/posts/records');
  if (!found) throw new Error('没有发出 posts 列表请求');
  return found;
}

describe('fetchPostFeed · /posts/ 与首页的取数口径', () => {
  it('按 URL 页码取已发布文章：published 过滤 + 稳定排序 + 12/页 + 正文投影', async () => {
    const feed = await fetchPostFeed({ page: 2, perPage: LIST_FEED_PER_PAGE });

    expect(feed.error).toBeUndefined();
    expect(feed.page).toBe(2);
    expect(feed.perPage).toBe(12);
    expect(feed.totalItems).toBe(95);
    expect(feed.totalPages).toBe(8);
    expect(feed.items).toHaveLength(12);
    expect(feed.queryKey).toBe('posts:page=2;perPage=12;tag=');
    expect(feed.queryKey).toBe(buildFeedQueryKey(2, 12));

    // 第 2 页必须是 13–24 名（稳定倒序），且草稿绝不混入。
    expect(feed.items[0]?.id).toBe('p-13');
    expect(feed.items.at(-1)?.id).toBe('p-24');
    expect(feed.items.some((item) => item.id === DRAFT.id)).toBe(false);
    expect(feed.items.some((item) => item.title.includes('DRAFT_TITLE_SENTINEL'))).toBe(false);

    // 正文被投影掉，只留长度（PostList 据此兼容阅读时长）。
    for (const item of feed.items) {
      expect('content' in item).toBe(false);
      expect(item.contentLength).toBeGreaterThan(0);
    }

    const request = lastPostsRequest();
    expect(request.params.get('page')).toBe('2');
    expect(request.params.get('perPage')).toBe('12');
    expect(request.params.get('sort')).toBe('-published_at,-id');
    expect(request.params.get('filter')).toContain('status = "published"');
    // 字段投影取回正文只为量长度，但列表契约里不保留正文。
    expect(request.params.get('fields')).toContain('content');
    expect(request.params.get('fields')).not.toContain('expand');
  });

  it('首页口径：perPage=6 时 totalPages 与首屏条数正确', async () => {
    const feed = await fetchPostFeed({ page: 1, perPage: 6 });

    expect(feed.items).toHaveLength(6);
    expect(feed.totalPages).toBe(16);
    expect(feed.items[0]?.id).toBe('p-01');
    expect(lastPostsRequest().params.get('perPage')).toBe('6');
  });

  it('非法页码收敛到第 1 页；越界页保留真实 totalPages 而不是夹到最后一页', async () => {
    expect(normalizeFeedPage('abc')).toBe(1);
    expect(normalizeFeedPage('0')).toBe(1);
    expect(normalizeFeedPage('-7')).toBe(1);
    expect(normalizeFeedPage('')).toBe(1);

    const firstPage = await fetchPostFeed({ page: Number.NaN, perPage: 12 });
    expect(firstPage.page).toBe(1);
    expect(lastPostsRequest().params.get('page')).toBe('1');

    clearPbResponseCache();
    const beyond = await fetchPostFeed({ page: 99, perPage: 12 });
    expect(beyond.page).toBe(99);
    expect(beyond.items).toEqual([]);
    expect(beyond.totalPages).toBe(8);
    expect(beyond.error).toBeUndefined();
  });

  it('取数失败带 error 返回（不伪装成空列表），且失败不进缓存、重试会真的成功', async () => {
    failPostsOnce = true;

    const failed = await fetchPostFeed({ page: 2, perPage: 12 });
    expect(failed.error).toContain('503');
    expect(failed.items).toEqual([]);
    expect(failed.totalPages).toBe(0);

    const retried = await fetchPostFeed({ page: 2, perPage: 12 });
    expect(retried.error).toBeUndefined();
    expect(retried.items).toHaveLength(12);
  });
});

describe('fetchPostFeed · 标签页 12 篇口径（tags → post_tags → posts）', () => {
  it('标签存在：按 12/页取该标签下的已发布文章，并复用页面已解析的 tagId', async () => {
    const feed = await fetchPostFeed({
      page: 1,
      perPage: LIST_FEED_PER_PAGE,
      tagSlug: TAG.slug,
      tagId: TAG.id,
    });

    expect(feed.error).toBeUndefined();
    expect(feed.tagSlug).toBe(TAG.slug);
    expect(feed.perPage).toBe(12);
    expect(feed.totalPages).toBe(2);
    expect(feed.items).toHaveLength(12);
    expect(feed.queryKey).toBe(buildFeedQueryKey(1, 12, TAG.slug));

    // 页面已经给到 tagId：不该再花一次 tags 查询。
    expect(requests.some((entry) => entry.pathname === '/api/collections/tags/records')).toBe(false);

    const relationRequest = requests.find((entry) => entry.pathname === '/api/collections/post_tags/records');
    expect(relationRequest?.params.get('filter')).toContain(`tag_id="${TAG.id}"`);
    expect(relationRequest?.params.get('perPage')).toBe('500');

    const request = lastPostsRequest();
    expect(request.params.get('perPage')).toBe('12');
    expect(request.params.get('filter')).toContain('status = "published"');
    // PocketBase 0.22.48 的 filter 没有 `in` 运算符：必须用括号 OR。
    expect(request.params.get('filter')).toContain('(id="p-01" || id="p-02"');
    expect(request.params.get('filter')).not.toContain('id in');
    expect(request.params.get('sort')).toBe('-published_at,-id');
  });

  it('没有传 tagId 时自己解析标签 slug', async () => {
    const feed = await fetchPostFeed({ page: 1, perPage: 12, tagSlug: TAG.slug });

    expect(feed.error).toBeUndefined();
    expect(feed.items).toHaveLength(12);
    expect(requests.some((entry) => entry.pathname === '/api/collections/tags/records')).toBe(true);
  });

  it('标签不存在 / 标签下没有关联文章：真空态（无 error，也不查文章）', async () => {
    const missing = await fetchPostFeed({ page: 1, perPage: 12, tagSlug: 'missing-tag' });
    expect(missing.error).toBeUndefined();
    expect(missing.items).toEqual([]);
    expect(missing.totalPages).toBe(0);
    expect(requests.some((entry) => entry.pathname === '/api/collections/posts/records')).toBe(false);

    requests.length = 0;
    const empty = await fetchPostFeed({ page: 1, perPage: 12, tagSlug: EMPTY_TAG.slug, tagId: EMPTY_TAG.id });
    expect(empty.error).toBeUndefined();
    expect(empty.items).toEqual([]);
    expect(empty.totalPages).toBe(0);
    expect(requests.some((entry) => entry.pathname === '/api/collections/posts/records')).toBe(false);
  });

  it('标签关联文章很多时按批拼 OR 条件：单次请求的 id 条件有上限，合并不丢不漏', async () => {
    const feed = await fetchPostFeed({
      page: 6,
      perPage: LIST_FEED_PER_PAGE,
      tagSlug: BIG_TAG.slug,
      tagId: BIG_TAG.id,
    });

    expect(feed.error, '分批取数不能把 400/超长 URL 变成故障').toBeUndefined();
    expect(feed.totalItems).toBe(70);
    expect(feed.totalPages).toBe(6);
    expect(feed.items).toHaveLength(10);
    // 稳定排序仍按 -published_at,-id：第 6 页是 b-10 … b-01。
    expect(feed.items[0]?.id).toBe('b-10');
    expect(feed.items.at(-1)?.id).toBe('b-01');
    expect(feed.items.some((item) => item.id === DRAFT.id)).toBe(false);

    const postsRequests = requests.filter(
      (entry) => entry.pathname === '/api/collections/posts/records',
    );
    expect(postsRequests.length, '70 个 id 必须拆成多批，不能拼成一个超长 filter').toBeGreaterThan(1);
    for (const request of postsRequests) {
      const filter = request.params.get('filter') ?? '';
      expect(filter).not.toContain('id in');
      const orTerms = filter.match(/\bid\s*=\s*"/g) ?? [];
      expect(orTerms.length, '单批 OR 条件必须有上限').toBeLessThanOrEqual(60);
      expect(filter).toContain('status = "published"');
    }
  });
});

describe('fetchTag · 区分「标签不存在」与「服务端故障」', () => {
  it('标签存在：返回 found + 标签信息', async () => {
    const result = await fetchTag(TAG.slug);

    expect(result.status).toBe('found');
    if (result.status === 'found') {
      expect(result.tag.id).toBe(TAG.id);
      expect(result.tag.name).toBe(TAG.name);
      expect(result.tag.slug).toBe(TAG.slug);
    }
  });

  it('标签不存在：missing（页面 404），不是故障（页面 503）', async () => {
    expect((await fetchTag('missing-tag')).status).toBe('missing');
  });

  it('网络 / PB 错误：error（页面 503），绝不误判成「标签不存在」', async () => {
    failTagsOnce = true;

    const failed = await fetchTag(TAG.slug);
    expect(failed.status).toBe('error');
    if (failed.status === 'error') expect(failed.reason).toContain('503');

    // 失败不进缓存：下一次请求是真实重试，能成功。
    const retried = await fetchTag(TAG.slug);
    expect(retried.status).toBe('found');
  });
});

describe('R2 页面接线（静态契约）', () => {
  function pageSource(relPath: string): string {
    return readFileSync(new URL(`../../pages/${relPath}`, import.meta.url), 'utf8');
  }

  it('/posts/：SSR 取 12/页、失败回 503、把 initialFeed 交给 PostList', () => {
    const src = pageSource('posts/index.astro');
    expect(src).toContain('fetchPostFeed');
    expect(src).toContain('normalizeFeedPage');
    expect(src).toContain('perPage={12}');
    expect(src).toContain('initialFeed={initialFeed}');
    expect(src).toContain('Astro.response.status = 503');
  });

  it('/tags/[slug]：SSR 取 12/页、404/503 分开、复用 tagId 并传 initialFeed', () => {
    const src = pageSource('tags/[slug].astro');
    expect(src).toContain('fetchPostFeed');
    // 标签解析网络错误必须是 503，不能落进 404 分支。
    expect(src).toContain("tagResult.status === 'error'");
    expect(src).toContain("tagResult.status === 'missing'");
    expect(src).toContain('Astro.response.status = 503');
    expect(src).toContain('tagId: tag.id');
    expect(src).toContain('perPage={12}');
    // 列表取数失败也要把带 error 的快照交给 PostList，让重试入口在首份 HTML 里可见。
    expect(src).toContain('initialFeed={initialFeed}');
    expect(src).toContain('Astro.response.status = 404');
  });

  it('首页：6/页且与计数并行取数，把 initialFeed 交给 PostList', () => {
    const src = pageSource('index.astro');
    expect(src).toContain('fetchPostFeed({ page: 1, perPage: HOME_FEED_PER_PAGE })');
    expect(src).toContain('Promise.all');
    expect(src).toContain('perPage={6}');
    expect(src).toContain('initialFeed={initialFeed}');
  });
});
