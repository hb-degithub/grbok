import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';

import type { Post } from '../../types/pocketbase';
import { buildFeedQueryKey, type InitialPostFeed, type PostFeedItem } from '../../lib/posts-feed';

/**
 * PostList 回归测试：阅读页的「编号行 + 细线分隔 + 可分享页码」。
 *
 * R2 之后锁定的行为契约：
 *   - 加载中 / 加载失败 / 空列表三态仍存在，且语义角色不变（status / alert）；
 *   - 失败态的重试按钮触发 usePosts 的真实重新取数（不再整页 reload）；
 *   - 每篇文章仍来自 SSR 快照或 usePosts，不在本地造数据；
 *   - 有 `initialFeed` 且 queryKey 一致时首帧直接渲染文章，usePosts 以
 *     `enabled: false` 启动（水合零重复请求）；queryKey 不一致才取数；
 *   - 独立列表页（syncPageQuery）的分页是真实 `<a href="?page=N">`，点击由岛
 *     接管并 replaceState 同步 URL；首页嵌入列表仍是按钮，不改 URL；
 *   - 页码窗口有限：首尾页 + 当前页 ±2，中间省略；
 *   - 越界页明确提示并给回第 1 页的链接，不静默夹到最后一页；
 *   - SSR 取数失败（initialFeed.error）显示 role="alert" + 重试，且不渲染文章。
 */

const { mockUsePosts } = vi.hoisted(() => ({ mockUsePosts: vi.fn() }));

vi.mock('../../hooks/usePocketBase', () => ({
  usePosts: mockUsePosts,
}));

vi.mock('../../hooks/useBreakpoint', () => ({
  default: () => ({
    isMobile: false,
    isTablet: false,
    isDesktop: true,
    currentBreakpoint: 'desktop',
    prefersReducedMotion: false,
  }),
}));

import PostList from './PostList';

const usePostsMock = vi.mocked(mockUsePosts);

function makePost(page: number, index: number): Post {
  return {
    id: `p-${page}-${index}`,
    title: `第 ${page} 页第 ${index + 1} 篇`,
    slug: `post-${page}-${index}`,
    content: 'x'.repeat(300),
    excerpt: `摘要 ${page}-${index}`,
    cover: '',
    status: 'published',
    author: 'user-1',
    published_at: '2026-01-02T03:04:05.000Z',
    views: 0,
    created: '2026-01-02T03:04:05.000Z',
    updated: '2026-01-02T03:04:05.000Z',
  };
}

function postsForPage(page: number, count = 12): Post[] {
  return Array.from({ length: count }, (_, i) => makePost(page, i));
}

function feedItem(page: number, index: number, contentLength = 300): PostFeedItem {
  const { content: _content, ...rest } = makePost(page, index);
  return { ...rest, contentLength };
}

function feedFor(
  options: {
    page?: number;
    count?: number;
    totalPages?: number;
    perPage?: number;
    tagSlug?: string;
    error?: string;
    contentLength?: number;
  } = {},
): InitialPostFeed {
  const page = options.page ?? 1;
  const perPage = options.perPage ?? 12;
  const count = options.count ?? perPage;
  return {
    items: Array.from({ length: count }, (_, index) => feedItem(page, index, options.contentLength)),
    page,
    perPage,
    totalPages: options.totalPages ?? 3,
    totalItems: (options.totalPages ?? 3) * perPage,
    tagSlug: options.tagSlug,
    queryKey: buildFeedQueryKey(page, perPage, options.tagSlug),
    error: options.error,
  };
}

function mockState(state: {
  posts?: Post[];
  loading?: boolean;
  error?: Error | null;
  totalPages?: number;
  retry?: () => void;
}) {
  usePostsMock.mockReturnValue({
    posts: state.posts ?? [],
    loading: state.loading ?? false,
    error: state.error ?? null,
    totalPages: state.totalPages ?? 1,
    retry: state.retry ?? vi.fn(),
  } as unknown as ReturnType<typeof mockUsePosts>);
}

function lastUsePostsOptions() {
  const lastCall = usePostsMock.mock.calls.at(-1);
  return (lastCall?.[3] ?? {}) as { enabled?: boolean };
}

/**
 * 从 SSR 标记里取出所有「显式写死」的 opacity 值。
 *
 * R2 审查阻塞项 C1：framer-motion 在服务端把 `initial` 值直接写进 style，
 * 于是 `initial={{ opacity: 0 }}` 会渲成 `style="opacity:0;..."`。关闭 JS（或水合
 * 之前）整块内容就真的不可见——`toBeVisible()` 不检查 opacity，测不出来。
 * 这里用真实 SSR 输出锁定「首份 HTML 不能自己把内容藏起来」。
 */
function hiddenOpacityValues(markup: string): number[] {
  const styles = [...markup.matchAll(/style="([^"]*)"/g)].map((match) => match[1] ?? '');
  const values: number[] = [];
  for (const style of styles) {
    const match = style.match(/opacity:\s*([0-9.]+)/);
    if (match) values.push(Number(match[1]));
  }
  return values.filter((value) => !(value > 0));
}

describe('PostList（编号行列表）', () => {
  beforeEach(() => {
    cleanup();
    usePostsMock.mockReset();
    mockState({});
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('加载中：保留 status 语义与加载提示', () => {
    mockState({ loading: true });
    render(<PostList perPage={12} />);

    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-label')).toBe('加载中');
    expect(status.textContent).toContain('正在加载文章');
    expect(lastUsePostsOptions()).toEqual({ enabled: true });
  });

  it('加载失败：保留 alert 语义；重试按钮触发真实重新取数而不是整页 reload', () => {
    const retry = vi.fn();
    const reload = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { href: 'http://localhost:3000/posts', reload },
    });

    mockState({ error: new Error('boom'), retry });
    render(<PostList perPage={12} />);

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('加载失败，请稍后重试')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
  });

  it('空列表：保留空态文案（与越界 / 故障区分）', () => {
    mockState({ posts: [] });
    render(<PostList perPage={12} />);

    expect(screen.getByText('暂无文章')).toBeTruthy();
    expect(screen.queryByText(/越界/)).toBeNull();
  });

  it('渲染 usePosts 返回的全部文章，序号从 01 开始', () => {
    mockState({ posts: postsForPage(1, 12) });
    render(<PostList perPage={12} />);

    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(screen.getByText('01')).toBeTruthy();
    expect(screen.getByText('第 1 页第 1 篇')).toBeTruthy();
    expect(screen.getByText('第 1 页第 12 篇')).toBeTruthy();
  });

  it('首页嵌入列表：分页仍是按钮，点击翻页发请求但不改写 URL', () => {
    mockState({ posts: postsForPage(1), totalPages: 3 });
    const replaceState = vi.spyOn(window.history, 'replaceState');

    render(<PostList perPage={6} />);
    const nav = screen.getByRole('navigation', { name: '文章分页' });
    expect(nav.querySelectorAll('a[href]')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '第 2 页' }));

    expect(usePostsMock).toHaveBeenLastCalledWith(2, 6, undefined, { enabled: true });
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('独立列表页：分页渲染真实 <a href="?page=N">，点击由岛接管并同步 URL', () => {
    mockState({ posts: postsForPage(1), totalPages: 3 });
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    render(<PostList perPage={12} syncPageQuery />);
    const nav = screen.getByRole('navigation', { name: '文章分页' });
    const page3 = screen.getByRole('link', { name: '第 3 页' });
    expect(page3.getAttribute('href')).toBe('?page=3');
    expect(nav.contains(page3)).toBe(true);

    fireEvent.click(page3);

    expect(usePostsMock).toHaveBeenLastCalledWith(3, 12, undefined, { enabled: true });
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(String(replaceState.mock.calls[0]?.[2] ?? '')).toContain('page=3');
  });

  it('initialFeed 与 queryKey 一致：首帧直接渲染文章，usePosts 首帧不发请求', () => {
    mockState({ posts: [] });
    const feed = feedFor({ page: 2 });

    render(<PostList perPage={12} initialPage={2} initialFeed={feed} />);

    expect(screen.getByText('第 2 页第 1 篇')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(screen.queryByRole('status')).toBeNull();
    expect(usePostsMock).toHaveBeenCalledWith(2, 12, undefined, { enabled: false });
  });

  it('initialFeed 的 queryKey 不匹配（标签/页码变化）时改走客户端取数', () => {
    const feed = feedFor({ page: 2 });

    render(<PostList perPage={12} initialPage={1} initialFeed={feed} />);

    expect(usePostsMock).toHaveBeenCalledWith(1, 12, undefined, { enabled: true });
  });

  it('标签页 initialFeed：queryKey 带 tagSlug，标签筛选不被改造丢弃', () => {
    const feed = feedFor({ page: 1, tagSlug: 'react' });

    render(<PostList perPage={12} tagSlug="react" initialFeed={feed} />);

    expect(usePostsMock).toHaveBeenCalledWith(1, 12, 'react', { enabled: false });
    expect(screen.getByText('第 1 页第 1 篇')).toBeTruthy();
  });

  it('SSR 取数失败：role=alert + 真实重试/返回入口，且不渲染任何文章', () => {
    const retry = vi.fn();
    mockState({ retry });
    const feed = feedFor({ page: 2, count: 0, error: 'HTTP 503' });

    render(<PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feed} />);

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('服务不可用');
    expect(alert.textContent).toContain('加载失败，请稍后重试');
    expect(screen.queryByText('第 2 页第 1 篇')).toBeNull();
    expect(screen.getByRole('link', { name: '重新加载列表' }).getAttribute('href')).toBe('?page=2');

    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    expect(retry).toHaveBeenCalledTimes(1);
    expect(usePostsMock).toHaveBeenLastCalledWith(2, 12, undefined, { enabled: true });
  });

  it('越界页：明确提示并给回第 1 页的链接，不静默夹到最后一页', () => {
    const feed = feedFor({ page: 99, count: 0, totalPages: 3 });

    render(<PostList perPage={12} initialPage={99} syncPageQuery initialFeed={feed} />);

    const notice = screen.getByRole('alert');
    expect(notice.textContent).toMatch(/越界|超出/);
    expect(screen.getByRole('link', { name: '回到第 1 页' }).getAttribute('href')).toBe('?page=1');
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    // 越界不是「自动跳到最后一页」：不会悄悄改成第 3 页。
    expect(usePostsMock).toHaveBeenLastCalledWith(99, 12, undefined, { enabled: false });
  });

  it('页码窗口有限：只渲染首尾页与当前页 ±2', () => {
    const feed = feedFor({ page: 10, totalPages: 20 });

    render(<PostList perPage={12} initialPage={10} syncPageQuery initialFeed={feed} />);

    const pageLinks = screen.getAllByRole('link', { name: /^第 \d+ 页$/ });
    const numbers = pageLinks.map((link) =>
      Number(link.getAttribute('aria-label')?.match(/\d+/)?.[0]),
    );
    expect(numbers).toEqual([1, 8, 9, 10, 11, 12, 20]);
    expect(screen.queryByRole('link', { name: '第 2 页' })).toBeNull();
    expect(numbers.length).toBeLessThan(20);
  });

  it('initialFeed 保留阅读时长口径：contentLength 决定分钟数，但正文不进 props', () => {
    const feed = feedFor({ page: 1, count: 1, totalPages: 1, contentLength: 600 });

    render(<PostList perPage={12} initialFeed={feed} />);

    expect(screen.getByText('2 分钟阅读')).toBeTruthy();
    expect(feed.items.every((item) => !('content' in item))).toBe(true);
  });

  it('initialPage 决定首屏取数页码，非法值（0 / NaN / 负数）收敛到第 1 页', () => {
    render(<PostList perPage={12} initialPage={3} />);
    expect(usePostsMock).toHaveBeenLastCalledWith(3, 12, undefined, { enabled: true });
    cleanup();

    render(<PostList perPage={12} initialPage={0} />);
    expect(usePostsMock).toHaveBeenLastCalledWith(1, 12, undefined, { enabled: true });
    cleanup();

    render(<PostList perPage={12} initialPage={Number.NaN} />);
    expect(usePostsMock).toHaveBeenLastCalledWith(1, 12, undefined, { enabled: true });
  });

  it('URL 页码越界（无 SSR 快照）时仍明确提示，而不是显示成「暂无文章」', async () => {
    usePostsMock.mockImplementation(((page: number) => ({
      posts: page > 3 ? [] : postsForPage(page, 1),
      loading: false,
      error: null,
      totalPages: 3,
      retry: vi.fn(),
    })) as unknown as typeof mockUsePosts);

    render(<PostList perPage={12} initialPage={99} />);

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/越界|超出/));
    expect(screen.queryByText('暂无文章')).toBeNull();
  });

  it('单页时不渲染分页导航', () => {
    mockState({ posts: postsForPage(1, 3), totalPages: 1 });
    render(<PostList perPage={12} />);

    expect(screen.queryByRole('navigation', { name: '文章分页' })).toBeNull();
  });

  /* ------------------------------------------------------------------ */
  /* R2 审查阻塞项 C1：首份 HTML 不能被 initial 动效藏起来（无 JS 也要可见） */
  /* ------------------------------------------------------------------ */

  it('SSR 首份 HTML：文章行 / 列表包裹层 / 分页导航都不写死 opacity:0', () => {
    mockState({});
    const feed = feedFor({ page: 2, totalPages: 3 });

    const html = renderToStaticMarkup(
      <PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feed} />,
    );

    expect(html, 'SSR 必须直出文章标题与真实链接').toContain('第 2 页第 1 篇');
    expect(html).toContain('href="/posts/post-2-0"');
    expect(hiddenOpacityValues(html), 'SSR 首份 HTML 不得出现 opacity:0（无 JS 会看不见）').toEqual(
      [],
    );
  });

  it('SSR 首份 HTML：错误态 / 越界态 / 空态同样不写死 opacity:0', () => {
    mockState({});
    const errorHtml = renderToStaticMarkup(
      <PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feedFor({ page: 2, count: 0, error: 'HTTP 503' })} />,
    );
    expect(errorHtml).toContain('加载失败，请稍后重试');
    expect(hiddenOpacityValues(errorHtml), 'SSR 错误态必须无 JS 可见').toEqual([]);

    const outOfRangeHtml = renderToStaticMarkup(
      <PostList perPage={12} initialPage={99} syncPageQuery initialFeed={feedFor({ page: 99, count: 0, totalPages: 3 })} />,
    );
    expect(outOfRangeHtml).toMatch(/越界|超出/);
    expect(hiddenOpacityValues(outOfRangeHtml), 'SSR 越界态必须无 JS 可见').toEqual([]);

    const emptyHtml = renderToStaticMarkup(
      <PostList perPage={12} initialFeed={feedFor({ page: 1, count: 0, totalPages: 0 })} />,
    );
    expect(emptyHtml).toContain('暂无文章');
    expect(hiddenOpacityValues(emptyHtml), 'SSR 空态必须无 JS 可见').toEqual([]);
  });

  /* ------------------------------------------------------------------ */
  /* R2 审查阻塞项 I1：切客户端取数时，越界提示不能在加载态之前闪现        */
  /* ------------------------------------------------------------------ */

  it('切到客户端取数时，越界提示不能在加载态之前闪现', () => {
    // 水合首帧复用的 usePosts 状态：还在取数，totalPages 仍是旧值 1。
    mockState({ loading: true, posts: [], totalPages: 1 });
    const feed = feedFor({ page: 1, totalPages: 3 });

    render(<PostList perPage={12} syncPageQuery initialFeed={feed} />);

    // 用户点第 3 页 → clientMode；此时 totalPages=1、currentPage=3。
    fireEvent.click(screen.getByRole('link', { name: '第 3 页' }));

    expect(
      screen.queryByText(/越界|超出/),
      '加载尚未完成时，旧 totalPages 不能把新页码误判成越界',
    ).toBeNull();
    expect(
      screen.getByRole('status').getAttribute('aria-label'),
      '这一帧应该是加载态，而不是越界提示',
    ).toBe('加载中');
  });

  /* ------------------------------------------------------------------ */
  /* 分页小项：真实上一页/下一页链接 + 修饰键点击交给浏览器               */
  /* ------------------------------------------------------------------ */

  it('独立列表页：上一页 / 下一页是真实 <a href>（无 JS 可整页翻页）', () => {
    mockState({});
    const feed = feedFor({ page: 2, totalPages: 3 });

    render(<PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feed} />);

    expect(screen.getByRole('link', { name: '上一页' }).getAttribute('href')).toBe('?page=1');
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('href')).toBe('?page=3');
  });

  it('第 1 页没有上一页链接、末页没有下一页链接（不生成 ?page=0 / 越界 href）', () => {
    mockState({});
    const first = feedFor({ page: 1, totalPages: 3 });
    render(<PostList perPage={12} initialPage={1} syncPageQuery initialFeed={first} />);

    expect(screen.queryByRole('link', { name: '上一页' })).toBeNull();
    expect(screen.getByRole('link', { name: '下一页' }).getAttribute('href')).toBe('?page=2');
    cleanup();

    const last = feedFor({ page: 3, totalPages: 3 });
    render(<PostList perPage={12} initialPage={3} syncPageQuery initialFeed={last} />);

    expect(screen.queryByRole('link', { name: '下一页' })).toBeNull();
    expect(screen.getByRole('link', { name: '上一页' }).getAttribute('href')).toBe('?page=2');
  });

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd/Meta', { metaKey: true }],
    ['Shift', { shiftKey: true }],
  ] as const)('%s 点击分页：交给浏览器打开新标签，不 preventDefault、不接管取数', (_label, init) => {
    mockState({});
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    const feed = feedFor({ page: 2, totalPages: 3 });

    render(<PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feed} />);
    const next = screen.getByRole('link', { name: '下一页' });

    const notPrevented = fireEvent.click(next, init);

    expect(notPrevented, '修饰键点击不能 preventDefault，否则新标签页打不开').toBe(true);
    expect(replaceState).not.toHaveBeenCalled();
    expect(lastUsePostsOptions(), '修饰键点击不应触发岛内取数').toEqual({ enabled: false });
  });

  it('中键点击分页：不 preventDefault、不接管取数', () => {
    mockState({});
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    const feed = feedFor({ page: 2, totalPages: 3 });

    render(<PostList perPage={12} initialPage={2} syncPageQuery initialFeed={feed} />);
    const next = screen.getByRole('link', { name: '下一页' });

    const notPrevented = fireEvent.click(next, { button: 1 });

    expect(notPrevented, '中键点击不能 preventDefault，否则「在新标签打开」失效').toBe(true);
    expect(replaceState).not.toHaveBeenCalled();
    expect(lastUsePostsOptions()).toEqual({ enabled: false });
  });
});
