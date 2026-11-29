import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * B15 站点公开计数契约（2026-11-28 计划第 15 项）：
 *
 * 文章 / 标签 / 评论三组公开计数只发三次最小字段（id）读请求；
 * 评论不再读受限的 `comments` 集合，而是复用侧栏同一份 `public_comments`
 * 可见性条件（已审核、未删除、关联文章 published）。
 */

const { pbState } = vi.hoisted(() => ({
  pbState: {
    calls: [] as Array<{
      collection: string;
      page: number;
      perPage: number;
      options: Record<string, unknown>;
    }>,
    getList: vi.fn(),
  },
}));

vi.mock('../../pocketbase', () => ({
  getPocketBase: () => ({
    collection: (collection: string) => ({
      getList: (page: number, perPage: number, options: Record<string, unknown> = {}) => {
        pbState.calls.push({ collection, page, perPage, options });
        return pbState.getList(collection, page, perPage, options);
      },
    }),
  }),
}));

import { PUBLIC_COMMENT_FILTER } from '../commentSidebarService';
import { siteStatsService } from '../siteStatsService';

beforeEach(() => {
  pbState.calls = [];
  pbState.getList.mockReset();
  pbState.getList.mockImplementation((collection: string) => {
    const totals: Record<string, number> = { posts: 12, tags: 4, public_comments: 7 };
    return Promise.resolve({ items: [], totalItems: totals[collection] ?? 0 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('siteStatsService · 公开计数最小读取', () => {
  it('三组计数各一次读请求，全部裁剪为 id，评论走 public_comments', async () => {
    const counts = await siteStatsService.getSiteCounts();

    expect(counts).toEqual({ posts: 12, tags: 4, comments: 7 });
    expect(pbState.calls.map((call) => call.collection)).toEqual([
      'posts',
      'tags',
      'public_comments',
    ]);
    for (const call of pbState.calls) {
      expect(call.page, `${call.collection} 只取第一页`).toBe(1);
      expect(call.perPage, `${call.collection} 只取一条`).toBe(1);
      expect(call.options.fields, `${call.collection} 只取 id`).toBe('id');
    }
    expect(pbState.calls[0].options.filter).toBe('status = "published"');
    expect(pbState.calls[2].options.filter).toBe(PUBLIC_COMMENT_FILTER);
    expect(pbState.calls.some((call) => call.collection === 'comments')).toBe(false);
  });

  it('单独的评论计数只发一次 public_comments 读请求', async () => {
    await expect(siteStatsService.getPublicCommentCount()).resolves.toBe(7);

    expect(pbState.calls).toHaveLength(1);
    expect(pbState.calls[0].collection).toBe('public_comments');
    expect(pbState.calls[0].perPage).toBe(1);
    expect(pbState.calls[0].options.fields).toBe('id');
    expect(pbState.calls[0].options.filter).toBe(PUBLIC_COMMENT_FILTER);
  });
});
