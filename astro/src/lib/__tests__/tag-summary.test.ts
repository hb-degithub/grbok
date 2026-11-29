import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearPbResponseCache } from '../pb-cache';
import {
  TAG_INDEX_PER_PAGE,
  TAG_TOP_POST_COUNT,
  buildTagIndexRows,
  fetchTagSummaries,
  normalizeTagPage,
  tagPageHref,
} from '../tag-summary';
import type { TagIndexItem, TagRelationSnapshot, TagSummaryResult } from '../tag-summary';

/**
 * B17 标签页并行读取 + 服务端准确统计（2026-11-28 计划第 17 项）。
 *
 * 这里锁定的是 `tag-summary.ts` 的行为契约：
 *   - 标签列表分页参数明确（page / perPage / 稳定排序），页码收敛与分页链接真实可点；
 *   - 服务端汇总接口失败时返回「降级」结果而不是抛异常（标签列表照常渲染）；
 *   - 页面行模型永远按标签一一输出（零篇标签必须保留），数据库结果缺失时才回退到
 *     并行的关系快照，且前三篇统一按 `published_at DESC, id DESC` 排序；
 *   - 汇总失败且关系快照也失败时，不得把「未知」伪装成「0 篇」。
 *
 * 真实 PB（0.22.48）上的 SQL 分组准确性由 `tests/frontend-backend/tag_summary_fixture.mjs`
 * 的隔离实例夹具覆盖；这里用可注入的 globalThis.fetch 覆盖解析与降级分支。
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function stubFetch(handler: (url: string) => Promise<Response> | Response) {
  const calls: string[] = [];
  const mock = vi.fn(async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    return handler(url);
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

const tag = (id: string): TagIndexItem => ({ id, name: `标签 ${id}`, slug: `tag-${id}`, description: '' });

beforeEach(() => {
  clearPbResponseCache();
  vi.stubEnv('PUBLIC_POCKETBASE_URL', 'http://pb.test');
});

afterEach(() => {
  clearPbResponseCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('标签列表分页口径', () => {
  it('每页 24 个标签，榜单保留 3 篇最新文章', () => {
    expect(TAG_INDEX_PER_PAGE).toBe(24);
    expect(TAG_TOP_POST_COUNT).toBe(3);
  });

  it('页码收敛：空 / 非数字 / 0 / 负数回第 1 页，小数取整', () => {
    for (const value of [undefined, null, '', 'abc', '0', '-2', 0, -1]) {
      expect(normalizeTagPage(value), `输入 ${String(value)}`).toBe(1);
    }
    expect(normalizeTagPage('3')).toBe(3);
    expect(normalizeTagPage('2.9')).toBe(2);
    expect(normalizeTagPage(7)).toBe(7);
  });

  it('分页链接是真实 URL：第 1 页省略参数，其余页 ?page=N', () => {
    expect(tagPageHref(1)).toBe('/tags');
    expect(tagPageHref(2)).toBe('/tags?page=2');
    expect(tagPageHref(9)).toBe('/tags?page=9');
    expect(tagPageHref(0)).toBe('/tags');
    expect(tagPageHref(Number.NaN)).toBe('/tags');
  });
});

describe('fetchTagSummaries · 服务端分组统计', () => {
  it('按当前页标签批量请求只读汇总接口', async () => {
    const { calls } = stubFetch(() =>
      jsonResponse({
        tagIds: ['t1', 't2'],
        groups: [
          { tagId: 't1', total: 7, posts: [{ id: 'p1', title: 'A', slug: 'a', published_at: '2026-11-01 00:00:00.000Z' }] },
          { tagId: 't2', total: 0, posts: [] },
        ],
      }),
    );

    const result = await fetchTagSummaries(['t1', 't2']);

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]);
    expect(url.pathname).toBe('/api/public/tag-summary');
    expect(url.searchParams.get('tagIds')).toBe('t1,t2');
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.groups.get('t1')).toEqual({
      total: 7,
      posts: [{ id: 'p1', title: 'A', slug: 'a', published_at: '2026-11-01 00:00:00.000Z' }],
    });
    expect(result.groups.get('t2')).toEqual({ total: 0, posts: [] });
  });

  it('空列表不发请求；非法 id 被剔除，避免把任意字符串拼进查询', async () => {
    const { calls } = stubFetch(() => jsonResponse({ groups: [] }));

    await expect(fetchTagSummaries([])).resolves.toEqual({ ok: true, groups: new Map() });
    expect(calls).toHaveLength(0);

    await fetchTagSummaries(['t1', 'bad id"', '']);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]).searchParams.get('tagIds')).toBe('t1');
  });

  it('汇总接口故障时降级为空结果，不抛异常', async () => {
    stubFetch(() => jsonResponse({ message: 'boom' }, 500));

    const result = await fetchTagSummaries(['t1']);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('500');
    expect(result.groups.size).toBe(0);
  });

  it('故障不进入缓存：下一次调用会真的重试', async () => {
    let failedOnce = false;
    const { calls } = stubFetch(() => {
      if (failedOnce) return jsonResponse({ groups: [{ tagId: 't1', total: 1, posts: [] }] });
      failedOnce = true;
      return jsonResponse({ message: 'boom' }, 503);
    });

    const first = await fetchTagSummaries(['t1']);
    const second = await fetchTagSummaries(['t1']);

    expect(first.ok).toBe(false);
    expect(second.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe('buildTagIndexRows · 零篇保留与前三篇口径', () => {
  const tags = [tag('a'), tag('b'), tag('c'), tag('d')];

  const summary: TagSummaryResult = {
    ok: true,
    groups: new Map([
      [
        'a',
        {
          total: 7,
          // 故意乱序 + 同发布时间：页面必须按 published_at DESC, id DESC 补齐稳定排序。
          posts: [
            { id: 'p2', title: '二', slug: 'p2', published_at: '2026-11-01 00:00:00.000Z' },
            { id: 'p4', title: '四', slug: 'p4', published_at: '2026-10-01 00:00:00.000Z' },
            { id: 'p3', title: '三', slug: 'p3', published_at: '2026-11-01 00:00:00.000Z' },
            { id: 'p1', title: '一', slug: 'p1', published_at: '2026-12-01 00:00:00.000Z' },
          ],
        },
      ],
      ['b', { total: 0, posts: [] }],
    ]),
  };

  it('每个标签都输出一行，零篇标签不被过滤', () => {
    const rows = buildTagIndexRows(tags, summary, { groups: new Map() });

    expect(rows.map((row) => row.tag.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(rows.find((row) => row.tag.id === 'b')).toMatchObject({ total: 0, posts: [], source: 'database' });
    // 汇总成功时，缺失的标签就是真实的 0 篇，不能回退成关系快照里的旧数据。
    expect(rows.find((row) => row.tag.id === 'c')).toMatchObject({ total: 0, source: 'database' });
  });

  it('总数取服务端值，前三篇按 published_at DESC, id DESC 排序并截断', () => {
    const rows = buildTagIndexRows(tags, summary, { groups: new Map() });
    const row = rows.find((item) => item.tag.id === 'a');

    expect(row?.total).toBe(7);
    expect(row?.source).toBe('database');
    expect(row?.posts.map((post) => post.id)).toEqual(['p1', 'p3', 'p2']);
  });

  it('汇总失败时回退到并行的关系快照，并标记降级来源', () => {
    const fallback: TagRelationSnapshot = {
      groups: new Map([
        ['a', { total: 2, posts: [{ id: 'p1', title: '一', slug: 'p1', published_at: '2026-12-01 00:00:00.000Z' }] }],
        ['c', { total: 1, posts: [{ id: 'p9', title: '九', slug: 'p9', published_at: '2026-11-20 00:00:00.000Z' }] }],
      ]),
    };

    const rows = buildTagIndexRows(tags, { ok: false, groups: new Map(), error: 'HTTP 503' }, fallback);

    expect(rows.find((row) => row.tag.id === 'a')).toMatchObject({ total: 2, source: 'relation-fallback' });
    expect(rows.find((row) => row.tag.id === 'c')).toMatchObject({ total: 1, source: 'relation-fallback' });
    expect(rows.find((row) => row.tag.id === 'c')?.posts.map((post) => post.id)).toEqual(['p9']);
  });

  it('两级降级都失败时保持标签，但把未知标成 unknown 而不是 0 篇', () => {
    const rows = buildTagIndexRows(tags, { ok: false, groups: new Map(), error: 'HTTP 503' }, { groups: new Map() });

    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.total).toBeNull();
      expect(row.posts).toEqual([]);
      expect(row.source).toBe('unknown');
    }
  });

  it('非法总数字段收敛为 0，负值不输出', () => {
    const rows = buildTagIndexRows(
      [tag('a')],
      { ok: true, groups: new Map([['a', { total: -3, posts: [] }]]) },
      { groups: new Map() },
    );

    expect(rows[0].total).toBe(0);
  });
});
