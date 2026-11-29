import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * B15 评论侧栏公开可见性契约（2026-11-28 计划第 15 项）：
 *
 * `comments` 集合的 listRule 只放行管理员/文章作者，匿名与登录读者都读不到；
 * 侧栏最近评论与首页评论计数必须统一走公开视图 `public_comments`，并使用
 * **同一个**可见性条件：已审核、未删除、关联文章仍为 published。
 * 数量请求裁剪为最小字段（id），避免把正文/邮箱带进计数链路。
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

import {
  PUBLIC_COMMENT_COLLECTION,
  PUBLIC_COMMENT_COUNT_FIELDS,
  PUBLIC_COMMENT_FILTER,
  PUBLIC_COMMENT_LIST_FIELDS,
  commentSidebarService,
} from '../commentSidebarService';

beforeEach(() => {
  pbState.calls = [];
  pbState.getList.mockReset();
  pbState.getList.mockResolvedValue({ items: [], totalItems: 2 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('commentSidebarService · 最近列表与计数共用公开视图', () => {
  it('最近评论读 public_comments，使用公开可见性条件与裁剪字段', async () => {
    await commentSidebarService.getRecentApproved(5);

    expect(pbState.calls).toHaveLength(1);
    const call = pbState.calls[0];
    expect(call.collection).toBe(PUBLIC_COMMENT_COLLECTION);
    expect(call.collection).toBe('public_comments');
    expect(call.page).toBe(1);
    expect(call.perPage).toBe(5);
    expect(call.options.filter).toBe(PUBLIC_COMMENT_FILTER);
    expect(call.options.fields).toBe(PUBLIC_COMMENT_LIST_FIELDS);
    expect(call.options.sort).toBe('-created');
    // 列表只需要渲染用到的三列，不把邮箱/正文之外的后台字段带出来。
    expect(String(call.options.fields)).toBe('id,author_name,content');
    expect(call.options.filter).not.toContain('author_email');
  });

  it('评论计数读同一个 public_comments 与同一个可见性条件，只取 id 且 perPage=1', async () => {
    const total = await commentSidebarService.getPublicCount();

    expect(total).toBe(2);
    expect(pbState.calls).toHaveLength(1);
    const call = pbState.calls[0];
    expect(call.collection).toBe(PUBLIC_COMMENT_COLLECTION);
    expect(call.page).toBe(1);
    expect(call.perPage).toBe(1);
    expect(call.options.filter).toBe(PUBLIC_COMMENT_FILTER);
    expect(call.options.fields).toBe(PUBLIC_COMMENT_COUNT_FIELDS);
    expect(call.options.fields).toBe('id');
  });

  it('公开可见性条件同时覆盖已审核、未删除、关联文章已发布', () => {
    expect(PUBLIC_COMMENT_FILTER).toBe(
      'status = "approved" && deleted = false && post_id.status = "published"',
    );
  });

  it('最近列表与计数都不会退回 comments 集合', async () => {
    await commentSidebarService.getRecentApproved(5);
    await commentSidebarService.getPublicCount();

    expect(pbState.calls.every((call) => call.collection === 'public_comments')).toBe(true);
    expect(pbState.calls.map((call) => call.options.filter)).toEqual([
      PUBLIC_COMMENT_FILTER,
      PUBLIC_COMMENT_FILTER,
    ]);
  });
});
