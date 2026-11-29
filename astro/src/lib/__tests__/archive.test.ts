// @vitest-environment node
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { clearPbResponseCache } from '../pb-cache';
import {
  ARCHIVE_PER_PAGE,
  ARCHIVE_SORT,
  SITE_TIME_ZONE,
  buildArchiveHref,
  buildArchivePageTokens,
  fetchArchive,
  formatArchiveMonthDay,
  groupArchivePosts,
  normalizeArchivePage,
  parseArchiveYear,
  shanghaiDateParts,
} from '../archive';

/**
 * R7 行为测试 · 服务端归档取数与分组（`astro/src/lib/archive.ts`）。
 *
 * 验收口径（`docs/superpowers/plans/2026-11-28-reader-experience-and-release.md` §R7）：
 *   - 全站总数必须来自 PB 的 `totalItems`，不能把 perPage 截断后的条数当总数
 *     （夹具 501 篇已发布：旧实现的 `perPage=500` 只能看到 500 篇）；
 *   - 年份/月份按固定站点时区 Asia/Shanghai 归属：`2025-12-31T18:00:00Z` 属于
 *     2026 年 1 月，`2025-12-31T15:59:59Z` 仍是 2025 年 12 月；
 *   - 按年份分页，第 501 篇（最早一篇）可通过翻页到达，相邻页无重复无遗漏；
 *   - 排序固定 `-published_at,-id`：同一时间戳的文章顺序稳定；
 *   - 非法页码收敛到第 1 页；越界页/该年无文章与真故障必须区分；
 *   - PB 故障返回 `error`（页面据此 503），绝不伪装成「暂无归档文章」。
 *
 * 夹具是真实 Node HTTP 服务：实现 PB 列表语义（status 过滤 / 排序 / page /
 * perPage / totalItems / totalPages / fields），并只在 filter 含
 * `status="published"` 时隐藏草稿——漏掉公开过滤会直接让草稿进入断言。
 * 没有使用 published_at 日期范围过滤：归档实现必须翻页读全量元数据，
 * 不依赖 PB 的 datetime 比较语法（0.22.x 兼容性风险）。
 */

const SITE_TZ = 'Asia/Shanghai';

interface FixturePost {
  id: string;
  title: string;
  slug: string;
  status: string;
  published_at: string;
}

const pad = (value: number, width = 4) => String(value).padStart(width, '0');

/** 生成 2026 年已发布文章：374 篇均匀分布 + 6 篇年份边界/同时间戳特殊样本。 */
const POSTS_2026: FixturePost[] = (() => {
  const count = 374;
  const start = Date.UTC(2025, 11, 31, 16, 30, 0);
  const end = Date.UTC(2026, 11, 30, 15, 0, 0);
  const step = (end - start) / (count - 1);
  const generated: FixturePost[] = Array.from({ length: count }, (_, index) => {
    const n = pad(index + 1);
    return {
      id: `post-2026-${n}`,
      title: `2026 年文章 ${n}`,
      slug: `post-2026-${n}`,
      status: 'published',
      published_at: new Date(start + step * index).toISOString(),
    };
  });
  const specials: FixturePost[] = [
    // 上海 2026-01-01 00:00:00 整（UTC 前一天 16:00）
    { id: 'post-2026-boundary-midnight', title: '2026 年边界 · 零点', slug: 'boundary-2026-midnight', status: 'published', published_at: '2025-12-31T16:00:00.000Z' },
    // 上海 2026-01-01 02:00：UTC 仍是 2025-12-31，最容易错分到 2025 的样本
    { id: 'post-2026-boundary-early', title: '2026 年边界 · 凌晨', slug: 'boundary-2026-early', status: 'published', published_at: '2025-12-31T18:00:00.000Z' },
    // 上海 2026-01-01 07:59:59：UTC 跨年日当天
    { id: 'post-2026-boundary-late', title: '2026 年边界 · 清晨', slug: 'boundary-2026-late', status: 'published', published_at: '2025-12-31T23:59:59.000Z' },
    // 同时间戳一对：排序必须再用 id 倒序兜底（same-b 在 same-a 之前）
    { id: 'post-same-b', title: '同时间戳 · B', slug: 'same-b', status: 'published', published_at: '2026-06-01T04:00:00.000Z' },
    { id: 'post-same-a', title: '同时间戳 · A', slug: 'same-a', status: 'published', published_at: '2026-06-01T04:00:00.000Z' },
    // 上海 2026-12-31 23:00（UTC 12-31 15:00）
    { id: 'post-2026-end', title: '2026 年最后一天', slug: 'post-2026-end', status: 'published', published_at: '2026-12-31T15:00:00.000Z' },
  ];
  return [...generated, ...specials];
})();

/** 生成 2025 年已发布文章：119 篇均匀分布 + 2 篇边界特殊样本，共 121 篇。 */
const POSTS_2025: FixturePost[] = (() => {
  const count = 119;
  const start = Date.UTC(2025, 11, 30, 0, 0, 0);
  const end = Date.UTC(2025, 1, 1, 0, 0, 0);
  const step = (end - start) / (count - 1);
  const generated: FixturePost[] = Array.from({ length: count }, (_, index) => {
    const n = pad(index + 1);
    return {
      id: `post-2025-${n}`,
      title: `2025 年文章 ${n}`,
      slug: `post-2025-${n}`,
      status: 'published',
      published_at: new Date(start + step * index).toISOString(),
    };
  });
  const specials: FixturePost[] = [
    // 上海 2025-12-31 23:59:59.999：UTC 同日，仍是 2025
    { id: 'post-2025-boundary-late', title: '2025 年边界 · 岁末', slug: 'boundary-2025-late', status: 'published', published_at: '2025-12-31T15:59:59.999Z' },
    // 全站最早一篇：第 501 篇（按 -published_at,-id 排最后）
    { id: 'post-2025-oldest', title: '全站最早一篇文章', slug: 'oldest-2025', status: 'published', published_at: '2025-01-01T00:00:00.000Z' },
  ];
  return [...generated, ...specials];
})();

const DRAFTS: FixturePost[] = [
  { id: 'post-draft-2026', title: 'DRAFT_TITLE_SENTINEL_2026', slug: 'draft-2026', status: 'draft', published_at: '2026-05-01T00:00:00.000Z' },
  { id: 'post-draft-2025', title: 'DRAFT_TITLE_SENTINEL_2025', slug: 'draft-2025', status: 'draft', published_at: '2025-05-01T00:00:00.000Z' },
];

const ALL_PUBLISHED = [...POSTS_2026, ...POSTS_2025];
const ALL_RECORDS = [...ALL_PUBLISHED, ...DRAFTS];

/** 与 PB `-published_at,-id` 文本排序一致的比较器（SQLite BINARY 比较）。 */
function sortRecords(records: FixturePost[]): FixturePost[] {
  return [...records].sort((left, right) => {
    if (left.published_at !== right.published_at) {
      return left.published_at < right.published_at ? 1 : -1;
    }
    return left.id < right.id ? 1 : -1;
  });
}

const SORTED_PUBLISHED = sortRecords(ALL_PUBLISHED);
const SORTED_2025: FixturePost[] = SORTED_PUBLISHED.filter((post) => post.id.startsWith('post-2025-'));
const SORTED_2026: FixturePost[] = SORTED_PUBLISHED.filter((post) => !post.id.startsWith('post-2025-'));

/** 夹具控制项：一次性失败 / 少返回一条（用来证明「不完整扫描」会报错而不是静默截断）。 */
let failNext = 0;
let dropOneNext = false;
let emptyMode = false;

interface RecordedRequest {
  pathname: string;
  search: string;
  params: URLSearchParams;
}

const requests: RecordedRequest[] = [];
let server: ReturnType<typeof createServer>;
let origin = '';

function respond(res: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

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

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', origin);
  requests.push({ pathname: url.pathname, search: url.search, params: url.searchParams });

  if (url.pathname !== '/api/collections/posts/records') {
    respond(res, { code: 404, message: `no route for ${url.pathname}` }, 404);
    return;
  }

  if (failNext > 0) {
    failNext -= 1;
    respond(res, { code: 503, message: 'injected posts list failure' }, 503);
    return;
  }

  const filter = url.searchParams.get('filter') ?? '';
  if (emptyMode) {
    respond(res, { page: 1, perPage: 500, totalItems: 0, totalPages: 0, items: [] });
    return;
  }

  // 与真实 PB 唯一的「防伪」口径：filter 缺少 status="published" 时草稿会混入。
  const publishedOnly = /status\s*=\s*"published"/.test(filter);
  const pool = sortRecords(publishedOnly ? ALL_PUBLISHED : ALL_RECORDS);
  const page = positiveInt(url.searchParams.get('page'), 1);
  const perPage = positiveInt(url.searchParams.get('perPage'), 30);
  const data = pageResponse(pool, page, perPage);
  if (dropOneNext) {
    dropOneNext = false;
    data.items = data.items.slice(0, Math.max(0, data.items.length - 1));
  }
  respond(res, data);
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address unavailable');
  origin = `http://127.0.0.1:${address.port}`;
  process.env.PB_SERVER_URL = origin;
});

afterAll(async () => {
  delete process.env.PB_SERVER_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
  failNext = 0;
  dropOneNext = false;
  emptyMode = false;
  clearPbResponseCache();
});

function postsRequests(): RecordedRequest[] {
  return requests.filter((entry) => entry.pathname === '/api/collections/posts/records');
}

describe('归档分组 · 固定 Asia/Shanghai 时区', () => {
  it('站点时区与排序常量是契约的一部分', () => {
    expect(SITE_TIME_ZONE).toBe(SITE_TZ);
    expect(ARCHIVE_SORT).toBe('-published_at,-id');
  });

  it('shanghaiDateParts 按东八区解析，跨年边界不随服务器时区漂移', () => {
    expect(shanghaiDateParts('2025-12-31T18:00:00.000Z')).toEqual({ year: 2026, month: 1, day: 1 });
    expect(shanghaiDateParts('2025-12-31T15:59:59.999Z')).toEqual({ year: 2025, month: 12, day: 31 });
    // 整点边界：UTC 16:00 才是上海的次日 00:00
    expect(shanghaiDateParts('2025-12-31T16:00:00.000Z')).toEqual({ year: 2026, month: 1, day: 1 });
    expect(shanghaiDateParts('2026-01-01T15:00:00.000Z')).toEqual({ year: 2026, month: 1, day: 1 });
    expect(shanghaiDateParts('2026-01-01T17:00:00.000Z')).toEqual({ year: 2026, month: 1, day: 2 });
    expect(shanghaiDateParts('not-a-date')).toBeNull();
  });

  it('formatArchiveMonthDay 也按东八区显示，不能用 UTC 日期', () => {
    expect(formatArchiveMonthDay('2025-12-31T18:00:00.000Z')).toBe('01-01');
    expect(formatArchiveMonthDay('2025-12-31T15:59:59.999Z')).toBe('12-31');
    expect(formatArchiveMonthDay('')).toBe('');
  });

  it('groupArchivePosts 按上海年月分组，组内顺序稳定（同一时间戳用 id 倒序兜底）', () => {
    const groups = groupArchivePosts([
      { id: 'post-same-a', title: 'A', slug: 'same-a', published_at: '2026-06-01T04:00:00.000Z' },
      { id: 'post-same-b', title: 'B', slug: 'same-b', published_at: '2026-06-01T04:00:00.000Z' },
      { id: 'post-2025-late', title: '2025 岁末', slug: 'late', published_at: '2025-12-31T15:59:59.999Z' },
      { id: 'post-2026-early', title: '2026 凌晨', slug: 'early', published_at: '2025-12-31T18:00:00.000Z' },
      { id: 'post-broken', title: '坏日期', slug: 'broken', published_at: '' },
    ]);

    expect(groups.map((group) => group.year)).toEqual([2026, 2025]);
    const [year2026, year2025] = groups;
    expect(year2026?.months.map((month) => month.month)).toEqual([6, 1]);
    // 同一时间戳：id 倒序 → same-b 在 same-a 前
    expect(year2026?.months.flatMap((month) => month.posts).map((post) => post.slug)).toEqual([
      'same-b',
      'same-a',
      'early',
    ]);
    expect(year2025?.months[0]?.posts.map((post) => post.slug)).toEqual(['late']);
    // 坏日期不虚构年份，也不打断其它分组
    expect(JSON.stringify(groups)).not.toContain('broken');
  });

  it('groupArchivePosts 输入为空时返回空数组', () => {
    expect(groupArchivePosts([])).toEqual([]);
  });
});

describe('页码 / 年份参数收敛', () => {
  it('非法页码一律收敛到第 1 页', () => {
    for (const value of [null, undefined, '', ' ', 'abc', '0', '-7', '1.9', 'NaN', Number.NaN, -3]) {
      expect(normalizeArchivePage(value), `page=${String(value)}`).toBe(1);
    }
    expect(normalizeArchivePage('2')).toBe(2);
    expect(normalizeArchivePage(' 3 ')).toBe(3);
    expect(normalizeArchivePage(7)).toBe(7);
  });

  it('年份只接受 4 位数字；非法年份退化为「未指定」而不是 1970', () => {
    expect(parseArchiveYear('2026')).toBe(2026);
    expect(parseArchiveYear(2025)).toBe(2025);
    expect(parseArchiveYear(' 2024 ')).toBe(2024);
    for (const value of [null, undefined, '', 'abc', '26', '20266', '999', '2026-01']) {
      expect(parseArchiveYear(value), `year=${String(value)}`).toBeNull();
    }
  });

  it('buildArchiveHref 生成可分享 URL：第 1 页省略 page 参数', () => {
    expect(buildArchiveHref(2026, 1)).toBe('/archive?year=2026');
    expect(buildArchiveHref(2026, 3)).toBe('/archive?year=2026&page=3');
    expect(buildArchiveHref(null, 2)).toBe('/archive?page=2');
    expect(buildArchiveHref(2025, 0)).toBe('/archive?year=2025');
  });

  it('buildArchivePageTokens 始终包含首尾页，页码窗口随当前页移动', () => {
    expect(buildArchivePageTokens(1, 1)).toEqual([1]);
    expect(buildArchivePageTokens(1, 3)).toEqual([1, 2, 3]);
    expect(buildArchivePageTokens(5, 9)).toEqual([1, 'gap', 4, 5, 6, 'gap', 9]);
    expect(buildArchivePageTokens(9, 9)).toEqual([1, 'gap', 7, 8, 9]);
    expect(buildArchivePageTokens(1, 8)).toEqual([1, 2, 3, 'gap', 8]);
  });
});

describe('fetchArchive · 真实总数、按年份分页、第 501 篇可达', () => {
  it('全站总数来自 PB totalItems：501 篇（旧实现 perPage=500 会显示 500）', async () => {
    const archive = await fetchArchive({});

    expect(archive.state).toBe('ok');
    expect(archive.error).toBeUndefined();
    expect(archive.totalItems).toBe(501);
    expect(archive.undatedCount).toBe(0);
    expect(archive.years).toEqual([
      { year: 2026, totalItems: 380 },
      { year: 2025, totalItems: 121 },
    ]);
    // 默认展示最新有文章的年份。
    expect(archive.selectedYear).toBe(2026);
    expect(archive.requestedYear).toBeNull();
    expect(archive.page).toBe(1);
    expect(archive.perPage).toBe(ARCHIVE_PER_PAGE);
    expect(archive.totalPages).toBe(8);
    expect(archive.yearTotalItems).toBe(380);
    expect(archive.posts).toHaveLength(ARCHIVE_PER_PAGE);
    expect(archive.groups).toHaveLength(1);
    expect(archive.groups[0]?.year).toBe(2026);

    // 翻页读全量元数据：501 篇 / 500 每批 = 2 次请求，不是一次被截断。
    const listRequests = postsRequests();
    expect(listRequests).toHaveLength(2);
    for (const request of listRequests) {
      expect(request.params.get('filter')).toContain('status="published"');
      expect(request.params.get('sort')).toBe('-published_at,-id');
      expect(request.params.get('perPage')).toBe('500');
      expect(request.params.get('fields')).toBe('id,title,slug,published_at');
    }
    expect(listRequests.map((request) => request.params.get('page'))).toEqual(['1', '2']);

    // 草稿既不计入总数，也不进入任何一页。
    expect(JSON.stringify(archive)).not.toContain('DRAFT_TITLE_SENTINEL');
    expect(archive.posts.some((post) => post.id.startsWith('post-draft'))).toBe(false);
  });

  it('第 501 篇（最早一篇）在 2025 年最后一页可达，相邻页无重复无遗漏', async () => {
    const pages = [];
    for (let page = 1; page <= 3; page += 1) {
      clearPbResponseCache();
      pages.push(await fetchArchive({ year: '2025', page: String(page) }));
    }

    expect(pages.map((snapshot) => snapshot.state)).toEqual(['ok', 'ok', 'ok']);
    expect(pages.map((snapshot) => snapshot.totalPages)).toEqual([3, 3, 3]);
    expect(pages.map((snapshot) => snapshot.yearTotalItems)).toEqual([121, 121, 121]);
    expect(pages.map((snapshot) => snapshot.posts.length)).toEqual([50, 50, 21]);

    const reached = pages.flatMap((snapshot) => snapshot.posts.map((post) => post.slug));
    expect(new Set(reached).size, '跨页不得重复').toBe(121);
    expect(reached, '按 -published_at,-id 连续排列，无遗漏').toEqual(
      SORTED_2025.map((post) => post.slug),
    );
    // 最后一页的最后一条就是全站最早的文章。
    expect(reached.at(-1)).toBe('oldest-2025');
    // 2025 页面不得混入 2026 的文章。
    expect(pages.flatMap((snapshot) => snapshot.posts).some((post) => post.id.includes('2026'))).toBe(false);
  });

  it('年份分页边界：2026 年第 8 页只有 30 篇，2025 年第 1 页从 12 月开始', async () => {
    const last2026 = await fetchArchive({ year: '2026', page: '8' });
    expect(last2026.state).toBe('ok');
    expect(last2026.totalPages).toBe(8);
    expect(last2026.posts).toHaveLength(380 - 7 * ARCHIVE_PER_PAGE);
    expect(last2026.groups[0]?.months.map((month) => month.month)).toEqual([1]);

    clearPbResponseCache();
    const first2025 = await fetchArchive({ year: '2025', page: '1' });
    expect(first2025.state).toBe('ok');
    expect(first2025.posts[0]?.slug).toBe(SORTED_2025[0]?.slug);
    expect(first2025.groups[0]?.months[0]?.month).toBe(12);
  });

  it('跨年 UTC 边界按上海时区归属：2025-12-31T18:00Z 属于 2026 年 1 月', async () => {
    const early = await fetchArchive({ year: '2026', page: '8' });
    const earlySlugs = early.posts.map((post) => post.slug);
    expect(earlySlugs).toContain('boundary-2026-midnight');
    expect(earlySlugs).toContain('boundary-2026-early');
    expect(earlySlugs).toContain('boundary-2026-late');
    expect(earlySlugs).not.toContain('boundary-2025-late');
    // 边界文章确实落在 2026 年 1 月分组里。
    const january = early.groups[0]?.months.find((month) => month.month === 1);
    expect(january?.posts.map((post) => post.slug)).toEqual(expect.arrayContaining(['boundary-2026-early']));

    clearPbResponseCache();
    const late2025 = await fetchArchive({ year: '2025', page: '1' });
    const lateSlugs = late2025.posts.map((post) => post.slug);
    expect(lateSlugs).toContain('boundary-2025-late');
    expect(lateSlugs).not.toContain('boundary-2026-early');
    const december = late2025.groups[0]?.months.find((month) => month.month === 12);
    expect(december?.posts.map((post) => post.slug)).toContain('boundary-2025-late');
  });

  it('同一时间戳按 id 倒序稳定排序，不因分页/重复取数抖动', async () => {
    // 找到同时间戳文章所在页（按已排序夹具计算，不假设实现内部结构）。
    const index = SORTED_2026.findIndex((post) => post.slug === 'same-b');
    expect(index).toBeGreaterThanOrEqual(0);
    const page = Math.floor(index / ARCHIVE_PER_PAGE) + 1;

    const snapshot = await fetchArchive({ year: '2026', page });
    const slugs = snapshot.posts.map((post) => post.slug);
    expect(slugs.indexOf('same-b')).toBeGreaterThanOrEqual(0);
    expect(slugs.indexOf('same-a')).toBeGreaterThanOrEqual(0);
    expect(slugs.indexOf('same-b'), '同时间戳必须用 id 倒序兜底').toBeLessThan(slugs.indexOf('same-a'));
  });
});

describe('fetchArchive · 三种 SSR 结果必须区分', () => {
  it('非法页码收敛到第 1 页；非法年份退化为最新年份', async () => {
    const invalid = await fetchArchive({ page: 'abc' });
    expect(invalid.page).toBe(1);
    expect(invalid.selectedYear).toBe(2026);
    expect(invalid.posts).toHaveLength(ARCHIVE_PER_PAGE);

    clearPbResponseCache();
    const invalidYear = await fetchArchive({ year: 'abc', page: '0' });
    expect(invalidYear.state).toBe('ok');
    expect(invalidYear.page).toBe(1);
    expect(invalidYear.selectedYear).toBe(2026);
    expect(invalidYear.posts[0]?.slug).toBe((await fetchArchive({})).posts[0]?.slug);
  });

  it('越界页：明确区分，保留真实 totalPages / 年份总数，不返回故障态', async () => {
    const archive = await fetchArchive({ year: '2026', page: '99' });
    expect(archive.state).toBe('out-of-range');
    expect(archive.error).toBeUndefined();
    expect(archive.posts).toEqual([]);
    expect(archive.groups).toEqual([]);
    expect(archive.page).toBe(99);
    expect(archive.totalPages).toBe(8);
    expect(archive.yearTotalItems).toBe(380);
    expect(archive.totalItems).toBe(501);
  });

  it('指定年份无文章：该年空态，但全站总数与年份导航仍真实', async () => {
    const archive = await fetchArchive({ year: '2024' });
    expect(archive.state).toBe('year-empty');
    expect(archive.error).toBeUndefined();
    expect(archive.requestedYear).toBe(2024);
    expect(archive.selectedYear).toBe(2024);
    expect(archive.posts).toEqual([]);
    expect(archive.yearTotalItems).toBe(0);
    expect(archive.totalPages).toBe(0);
    expect(archive.totalItems).toBe(501);
    expect(archive.years.map((entry) => entry.year)).toEqual([2026, 2025]);
  });

  it('全站真实 0 篇已发布文章：真空态，而不是故障', async () => {
    emptyMode = true;
    const archive = await fetchArchive({});
    expect(archive.state).toBe('empty');
    expect(archive.error).toBeUndefined();
    expect(archive.totalItems).toBe(0);
    expect(archive.years).toEqual([]);
    expect(archive.selectedYear).toBeNull();
    expect(archive.posts).toEqual([]);
  });

  it('PB 故障：返回 error（页面据此 503），绝不伪装成空归档；失败不进缓存，重试真实成功', async () => {
    failNext = 1;
    const failed = await fetchArchive({ page: '2' });
    expect(failed.state).toBe('error');
    expect(failed.error).toContain('503');
    expect(failed.posts).toEqual([]);
    expect(failed.totalItems).toBe(0);
    // 故障态绝不能等价于「真空态」。
    expect(failed.state).not.toBe('empty');
    expect(failed.state).not.toBe('ok');

    const retried = await fetchArchive({ page: '2' });
    expect(retried.state).toBe('ok');
    expect(retried.totalItems).toBe(501);
    expect(retried.posts).toHaveLength(ARCHIVE_PER_PAGE);
  });

  it('扫描不完整（PB 少返回一条但 totalItems 仍在）：报错而不是把截断结果当总数', async () => {
    dropOneNext = true;
    const archive = await fetchArchive({});
    expect(archive.state).toBe('error');
    expect(archive.error).toBeTruthy();
    expect(archive.posts).toEqual([]);
  });
});

describe('R7 页面接线（静态契约）', () => {
  it('archive.astro 用 SSR 取数、故障 503、真实分页/年份链接，不再写死 perPage=500', () => {
    const src = readFileSync(new URL('../../pages/archive.astro', import.meta.url), 'utf8');
    for (const token of [
      'fetchArchive',
      'Astro.response.status = 503',
      'role="alert"',
      'aria-label="归档分页"',
      'aria-label="归档年份"',
      'buildArchiveHref',
      'formatArchiveMonthDay',
    ]) {
      expect(src, `archive.astro 缺少：${token}`).toContain(token);
    }
    expect(src, '归档页不得再把 500 条硬截断当作全站总数').not.toContain('perPage=500');
    expect(src, '归档页不得再把取数异常吞成空态').not.toContain('catch {}');
  });

  it('archive.ts 只读已发布文章并固定稳定排序', () => {
    const src = readFileSync(new URL('../archive.ts', import.meta.url), 'utf8');
    expect(src).toContain('status="published"');
    expect(src).toContain('-published_at,-id');
    expect(src).toContain('Asia/Shanghai');
  });
});
