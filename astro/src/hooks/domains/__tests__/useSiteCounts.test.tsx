import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';

/**
 * B15 useSiteCounts 契约（2026-11-28 计划第 15 项）：
 * - 首页 SSR 已有文章/标签数时绝不再请求它们，只补一次公开评论计数；
 * - 评论计数只在资料卡可见（浏览器水合）且命中登录态统计区时请求；
 * - 计数失败不阻塞 SSR 已给的数字，也不把占位符当数字渲染。
 */

const { getSiteCountsMock, getPublicCommentCountMock } = vi.hoisted(() => ({
  getSiteCountsMock: vi.fn(),
  getPublicCommentCountMock: vi.fn(),
}));

vi.mock('../../../lib/services/siteStatsService', () => ({
  siteStatsService: {
    getSiteCounts: getSiteCountsMock,
    getPublicCommentCount: getPublicCommentCountMock,
  },
}));

import { useSiteCounts } from '../useSiteCounts';

const SEED = { posts: 12, tags: 4 };

beforeEach(() => {
  getSiteCountsMock.mockReset();
  getPublicCommentCountMock.mockReset();
  getSiteCountsMock.mockResolvedValue({ posts: 12, tags: 4, comments: 7 });
  getPublicCommentCountMock.mockResolvedValue(7);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useSiteCounts · 复用 SSR 计数', () => {
  it('有 SSR 文章/标签数时只请求一次评论计数，不重复请求文章/标签', async () => {
    const { result } = renderHook(() => useSiteCounts(SEED, { enabled: true }));

    await waitFor(() => expect(getPublicCommentCountMock).toHaveBeenCalledTimes(1));
    expect(getSiteCountsMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(result.current.stats).toEqual([
        { label: '文章', value: '12' },
        { label: '标签', value: '4' },
        { label: '评论', value: '7' },
      ]),
    );
    expect(result.current.mounted).toBe(true);
  });

  it('资料卡不在可见/登录态统计区时不请求评论计数，登录后再补一次', async () => {
    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSiteCounts(SEED, { enabled }),
      { initialProps: { enabled: false } },
    );

    await waitFor(() => expect(getPublicCommentCountMock).not.toHaveBeenCalled());
    expect(getSiteCountsMock).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => expect(getPublicCommentCountMock).toHaveBeenCalledTimes(1));
  });

  it('没有 SSR 种子时也不会回退去请求文章/标签，只保留可用的评论数', async () => {
    const { result } = renderHook(() => useSiteCounts(undefined, { enabled: true }));

    await waitFor(() => expect(getPublicCommentCountMock).toHaveBeenCalledTimes(1));
    expect(getSiteCountsMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(result.current.stats).toEqual([
        { label: '文章', value: '—' },
        { label: '标签', value: '—' },
        { label: '评论', value: '7' },
      ]),
    );
  });

  it('评论计数失败时保留 SSR 数字，把缺失值留成占位符', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    getPublicCommentCountMock.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useSiteCounts(SEED, { enabled: true }));

    await waitFor(() => expect(result.current.mounted).toBe(true));
    expect(result.current.stats).toEqual([
      { label: '文章', value: '12' },
      { label: '标签', value: '4' },
      { label: '评论', value: '—' },
    ]);
    expect(errorSpy).toHaveBeenCalled();
  });
});
