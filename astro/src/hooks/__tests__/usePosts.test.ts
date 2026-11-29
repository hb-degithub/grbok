import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Post } from '../../types/pocketbase';
import { fetchPostFeed, toFeedItem, type PostFeedItem } from '../../lib/posts-feed';
import { clearPbResponseCache } from '../../lib/pb-cache';

/**
 * usePosts 行为契约（阅读路径：「失败可重试 + 不串页」）。
 *
 * 现状问题：
 * - 失败后只 setError，从不 setError(null)，所以「重试成功」在视图里仍然是失败态；
 * - 失败只能靠整页 reload 恢复，没有真正的重新取数入口；
 * - 请求没有序号/取消，切换页码后先发后到的旧响应会覆盖新页码的数据。
 *
 * 这里用假的 PocketBase 实例锁定行为，不 mock 整个 hook：
 *   - 失败 → retry() 真的重新请求 → 成功后 error 清空、数据与总页数更新；
 *   - retry() 保持当前页码；
 *   - 旧请求晚到不得覆盖新页码结果；
 *   - 标签不存在 / 标签下没有关联文章都返回真空态（无 error），且不查询文章；
 *   - 标签筛选仍走既有 tags + post_tags 关系，不改数据契约。
 */

const { getPocketBaseMock } = vi.hoisted(() => ({ getPocketBaseMock: vi.fn() }));

vi.mock('../../lib/services/authService', () => ({
  authService: { getPocketBase: getPocketBaseMock },
}));

import { POST_CARD_FIELDS, usePosts } from '../usePocketBase';

interface ListResult {
  items: Post[];
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
}

function post(id: string): Post {
  return {
    id,
    title: `文章 ${id}`,
    slug: `post-${id}`,
    content: 'x'.repeat(300),
    excerpt: `摘要 ${id}`,
    cover: '',
    status: 'published',
    author: 'user-1',
    published_at: '2026-01-02T03:04:05.000Z',
    views: 0,
    created: '2026-01-02T03:04:05.000Z',
    updated: '2026-01-02T03:04:05.000Z',
  };
}

function list(items: Post[], totalPages = 1): ListResult {
  return { items, page: 1, perPage: 12, totalItems: items.length, totalPages };
}

/** 只实现 usePosts 用到的 `filter` / `collection(...).getList|getFullList`。 */
function createFakePb() {
  const tagsGetList = vi.fn();
  const postTagsGetFullList = vi.fn();
  const postsGetList = vi.fn();

  const pb = {
    // 与 PocketBase 的占位符语法一致：{:name} → 带引号的参数值。
    filter: (template: string, params: Record<string, unknown> = {}) =>
      template.replace(/\{:(\w+)\}/g, (_match, key: string) => JSON.stringify(params[key] ?? '')),
    collection: (name: string) => {
      if (name === 'tags') return { getList: tagsGetList };
      if (name === 'post_tags') return { getFullList: postTagsGetFullList };
      if (name === 'posts') return { getList: postsGetList };
      throw new Error(`unexpected collection: ${name}`);
    },
  };

  return { pb, tagsGetList, postTagsGetFullList, postsGetList };
}

let fake: ReturnType<typeof createFakePb>;

beforeEach(() => {
  fake = createFakePb();
  getPocketBaseMock.mockReturnValue(fake.pb);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('usePosts · 失败可重试', () => {
  it('首次失败后 retry() 真实重新取数，成功后清空 error 并渲染新数据', async () => {
    fake.postsGetList.mockRejectedValueOnce(new Error('PB 不可达'));
    fake.postsGetList.mockResolvedValueOnce(list([post('a')], 3));

    const { result } = renderHook(() => usePosts(1, 12));

    await waitFor(() => expect(result.current.error?.message).toBe('PB 不可达'));
    expect(result.current.loading).toBe(false);
    expect(result.current.posts).toEqual([]);

    act(() => result.current.retry());

    await waitFor(() => expect(result.current.posts).toHaveLength(1));
    expect(result.current.posts[0]?.id).toBe('a');
    expect(result.current.totalPages).toBe(3);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(fake.postsGetList).toHaveBeenCalledTimes(2);
    const options = fake.postsGetList.mock.calls[1]?.[2] as Record<string, unknown>;
    // R2/B14：列表只要卡片字段，作者展开对公开列表取不到数据、已被移除。
    expect(options.expand).toBeUndefined();
    expect(String(options.fields)).toContain('content');
  });

  it('retry() 保持当前页码，不会把用户打回第一页', async () => {
    fake.postsGetList.mockRejectedValueOnce(new Error('boom'));
    fake.postsGetList.mockResolvedValueOnce(list([post('b')], 4));

    const { result } = renderHook(() => usePosts(3, 12));

    await waitFor(() => expect(result.current.error).not.toBeNull());
    act(() => result.current.retry());

    await waitFor(() => expect(result.current.posts[0]?.id).toBe('b'));
    expect(fake.postsGetList).toHaveBeenLastCalledWith(
      3,
      12,
      expect.objectContaining({ sort: '-published_at,-id' }),
    );
    expect(result.current.totalPages).toBe(4);
  });

  it('切换页码后，先发后到的旧请求不会覆盖新页码的数据', async () => {
    let resolveFirst: ((value: ListResult) => void) | undefined;
    fake.postsGetList.mockImplementationOnce(
      () =>
        new Promise<ListResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    fake.postsGetList.mockResolvedValueOnce(list([post('page-2')], 5));

    const { result, rerender } = renderHook(({ page }: { page: number }) => usePosts(page, 12), {
      initialProps: { page: 1 },
    });

    await waitFor(() => expect(fake.postsGetList).toHaveBeenCalledTimes(1));
    rerender({ page: 2 });
    await waitFor(() => expect(result.current.posts[0]?.id).toBe('page-2'));

    await act(async () => {
      resolveFirst?.(list([post('page-1')], 5));
      await Promise.resolve();
    });

    expect(result.current.posts[0]?.id).toBe('page-2');
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });
});

describe('usePosts · SSR 快照复用（R2）', () => {
  it('enabled=false 时首次 effect 不发请求，也不保持加载态', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => usePosts(2, 12, undefined, { enabled }),
      { initialProps: { enabled: false } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fake.postsGetList).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();

    let resolveFetch: ((value: ListResult) => void) | undefined;
    fake.postsGetList.mockImplementationOnce(
      () => new Promise<ListResult>((resolve) => { resolveFetch = resolve; }),
    );
    rerender({ enabled: true });

    // 翻回 enabled 的同一帧就必须是加载态：不能先闪一帧「暂无文章」再变骨架。
    expect(result.current.loading).toBe(true);
    expect(fake.postsGetList).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch?.(list([post('page-2')], 3));
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.posts[0]?.id).toBe('page-2'));
    expect(result.current.loading).toBe(false);
    expect(fake.postsGetList).toHaveBeenLastCalledWith(
      2,
      12,
      expect.objectContaining({ sort: '-published_at,-id' }),
    );
  });
});

describe('usePosts · 标签筛选仍走 post_tags 关系', () => {
  it('标签不存在：真空态（无 error），且不查询文章', async () => {
    fake.tagsGetList.mockResolvedValue({ items: [] });

    const { result } = renderHook(() => usePosts(1, 12, 'no-such-tag'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.posts).toEqual([]);
    expect(result.current.error).toBeNull();
    expect(result.current.totalPages).toBe(1);
    expect(fake.postsGetList).not.toHaveBeenCalled();
    expect(fake.tagsGetList).toHaveBeenCalledWith(
      1,
      1,
      expect.objectContaining({ filter: expect.stringContaining('slug') }),
    );
  });

  it('标签存在但没有 post_tags 关联：真空态，不查询文章', async () => {
    fake.tagsGetList.mockResolvedValue({ items: [{ id: 'tag-1' }] });
    fake.postTagsGetFullList.mockResolvedValue([]);

    const { result } = renderHook(() => usePosts(1, 12, 'react'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.posts).toEqual([]);
    expect(result.current.error).toBeNull();
    expect(fake.postsGetList).not.toHaveBeenCalled();
  });

  it('标签存在时用关联 post_id 组成过滤条件，并保留已发布 + 倒序 + expand', async () => {
    fake.tagsGetList.mockResolvedValue({ items: [{ id: 'tag-1' }] });
    fake.postTagsGetFullList.mockResolvedValue([{ post_id: 'p1' }, { post_id: 'p2' }]);
    fake.postsGetList.mockResolvedValue(list([post('p1')], 1));

    const { result } = renderHook(() => usePosts(1, 12, 'react'));

    await waitFor(() => expect(result.current.posts).toHaveLength(1));
    expect(fake.postTagsGetFullList).toHaveBeenCalledWith(
      expect.objectContaining({ fields: 'post_id' }),
    );

    const [page, perPage, options] = fake.postsGetList.mock.calls[0] as [
      number,
      number,
      { filter: string; sort?: string; expand?: string },
    ];
    expect(page).toBe(1);
    expect(perPage).toBe(12);
    expect(options.filter).toContain('status = "published"');
    // PocketBase 0.22.48 不支持 `id in "a,b"`：客户端标签筛选同样必须是括号 OR。
    expect(options.filter).toContain('(id="p1" || id="p2")');
    expect(options.filter).not.toContain('id in');
    expect(options.sort).toBe('-published_at,-id');
    expect(options.expand).toBeUndefined();
  });
});

/**
 * B14：客户端列表只取卡片字段。
 *
 * 约束（计划第 14 项）：
 *   - 返回封面、标题、slug、摘要、日期、标识、实际使用的标签、阅读分钟数所需信息；
 *   - 移除无用的 author expand（`users` 的 viewRule 只允许本人/管理员，公开列表展开
 *     恒为空，实测见 `pages/posts/[slug].astro` 的同款注释）；
 *   - 正文不在状态里外泄（投影成 contentLength），但必须取回正文来量真实字符数，
 *     否则「N 分钟阅读」会和既有口径不一致（中文 / emoji 都按 JS 字符串 `.length` 计）。
 */
describe('usePosts · 卡片字段投影（B14）', () => {
  it('列表请求带 fields 投影、不展开作者，也不取卡片用不到的大字段', async () => {
    fake.postsGetList.mockResolvedValue(list([post('a')], 2));

    const { result } = renderHook(() => usePosts(1, 12));
    await waitFor(() => expect(result.current.posts).toHaveLength(1));

    const options = fake.postsGetList.mock.calls[0]?.[2] as Record<string, unknown>;
    const fields = String(options.fields ?? '');
    expect(fields, '必须显式投影字段，不能整条记录返回').not.toBe('');
    expect(fields.split(',').sort()).toEqual(
      ['cover', 'content', 'excerpt', 'id', 'published_at', 'slug', 'status', 'title'].sort(),
    );
    // content 只用于量字符数（阅读时长口径），投影后不会进入状态 / 岛屿 props。
    expect(fields).toContain('content');
    expect(options.expand, 'author expand 对公开列表无效，必须移除').toBeUndefined();
    for (const unused of ['seo_title', 'seo_description', 'seo_keywords', 'views', 'is_ai', 'author']) {
      expect(fields.split(','), `卡片用不到的字段不该请求：${unused}`).not.toContain(unused);
    }
  });

  it('返回条目是卡片投影：正文不外泄、contentLength 保留，与 SSR 是同一个投影', async () => {
    const record = post('a');
    fake.postsGetList.mockResolvedValue(list([record], 1));

    const { result } = renderHook(() => usePosts(1, 12));
    await waitFor(() => expect(result.current.posts).toHaveLength(1));

    const item = result.current.posts[0] as PostFeedItem & { content?: string };
    expect(item.content).toBeUndefined();
    expect(item.contentLength).toBe(record.content.length);
    expect(item.title).toBe(record.title);
    expect(item.slug).toBe(record.slug);
    expect(item.excerpt).toBe(record.excerpt);
    expect(item.published_at).toBe(record.published_at);
    // SSR 首屏（fetchPostFeed → toFeedItem）与客户端水合后翻页必须是同一份投影。
    expect(item).toEqual(toFeedItem(record));
  });

  it('空正文投影为 contentLength 0（阅读时长由卡片兜底为 1 分钟）', async () => {
    fake.postsGetList.mockResolvedValue(list([{ ...post('empty'), content: '' }], 1));

    const { result } = renderHook(() => usePosts(1, 12));
    await waitFor(() => expect(result.current.posts).toHaveLength(1));

    expect((result.current.posts[0] as PostFeedItem).contentLength).toBe(0);
  });

  it('投影不改变翻页与总页数口径', async () => {
    fake.postsGetList.mockResolvedValue(list([post('a')], 4));

    const { result } = renderHook(() => usePosts(3, 12));
    await waitFor(() => expect(result.current.posts).toHaveLength(1));

    expect(result.current.totalPages).toBe(4);
    const [page, perPage] = fake.postsGetList.mock.calls[0] as [number, number];
    expect(page).toBe(3);
    expect(perPage).toBe(12);
  });
});

/**
 * B14：SSR 直出（`fetchPostFeed`）与客户端翻页（`usePosts`）必须是同一份投影。
 *
 * 否则水合后翻页会出现「卡片字段变多/变少」的闪变：SSR 只给卡片字段，
 * 客户端却拿到整篇正文与作者展开。这里直接比对两条路径真正发出的 `fields`。
 */
describe('usePosts · 与 SSR 首屏同一组字段（B14）', () => {
  it('SSR 取数字段与客户端列表请求的 fields 完全一致', async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    // 只拦 SSR 的直连取数：返回空列表，避免依赖真实 PocketBase。
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: [], page: 1, perPage: 12, totalItems: 0, totalPages: 0 }),
      } as unknown as Response;
    }) as typeof fetch;

    try {
      clearPbResponseCache();
      const feed = await fetchPostFeed({ page: 1, perPage: 12 });
      expect(feed.error).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      clearPbResponseCache();
    }

    const ssrUrl = urls.find((url) => url.includes('/api/collections/posts/records'));
    expect(ssrUrl, '没有捕获到 SSR 列表请求').toBeTruthy();
    const ssrFields = (new URL(ssrUrl as string).searchParams.get('fields') ?? '').split(',');
    expect(ssrFields.sort()).toEqual([...POST_CARD_FIELDS.split(',')].sort());
  });
});
