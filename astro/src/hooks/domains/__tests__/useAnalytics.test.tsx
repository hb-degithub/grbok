import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * useAnalytics 行为契约（设计 §6.1 / §9.1）。
 *
 * - 首次加载解析 URL，只认白名单参数；非法值失败关闭并留下 issue，绝不静默发出去；
 * - 公开范围不把管理筛选（country / region / device）、dimension、page、limit
 *   带进请求或写回 URL；
 * - 切换筛选时取消/丢弃旧响应，旧响应不得覆盖新条件；
 * - 总览与下钻是两套独立状态，局部失败保留上一次成功数据并可分别重试；
 * - 后退恢复 URL 状态且不产生重复历史条目。
 */

const service = vi.hoisted(() => ({
  overview: vi.fn(),
  drilldown: vi.fn(),
  exportCsv: vi.fn(),
}));

vi.mock('../../../lib/services/analyticsService', () => ({ analyticsService: service }));

import { useAnalytics } from '../useAnalytics';
import { onStepUpRequired } from '../../../lib/step-up-recovery';
import type {
  AnalyticsDrilldown,
  AnalyticsFilters,
  AnalyticsMetrics,
  AnalyticsOverview,
  AnalyticsScope,
} from '../../../lib/analytics/types';

const baseMetrics: AnalyticsMetrics = {
  pageViews: 158,
  visitorDays: 157,
  averageDaily: 5.27,
  completeDayAverage: 5.28,
  coveredDayAverage: 5.27,
  todayPartial: 5,
  interactions: 3,
};

function overviewFixture(overrides: Partial<AnalyticsOverview> = {}): AnalyticsOverview {
  return {
    meta: {
      range: '30d',
      fromDay: '2026-10-29',
      toDay: '2026-11-27',
      from: '2026-10-28 16:00:00.000Z',
      toExclusive: '2026-11-27 16:00:00.000Z',
      compare: true,
      previous: { fromDay: '2026-10-11', toDay: '2026-11-25' },
      timezone: 'Asia/Shanghai',
      generatedAt: '2026-11-27T01:00:00.000Z',
      filters: {},
      dimension: null,
      scope: 'public',
    },
    coverage: {
      mode: 'mixed-daily',
      timezone: 'Asia/Shanghai',
      sourceMinDay: '2026-06-30',
      rawFromDay: '2026-08-30',
      rawStartDay: '2026-08-30',
      lastFinalizedDay: '2026-11-26',
      windowStartDay: '2026-10-29',
      windowEndDay: '2026-11-27',
      metricEndDay: '2026-11-27',
      coveredDays: 30,
      missingDays: [],
      partial: false,
      detail: 'available',
    },
    metrics: baseMetrics,
    compare: { available: true, baseline: 5, delta: 0.27, reason: null },
    series: [{ bucket: '2026-11-27', pageViews: 5, visitorDays: 5, complete: false }],
    countries: [{ key: 'CN', level: 'medium' }],
    smallCountryCount: 0,
    geo: { status: 'ready' },
    availability: { views: true, interactions: true, geo: true },
    topPosts: [],
    topReferrers: [],
    topDevices: null,
    ...overrides,
  };
}

function drilldownFixture(overrides: Partial<AnalyticsDrilldown> = {}): AnalyticsDrilldown {
  return {
    ...overviewFixture(),
    items: [{ key: 'CN', label: 'CN', views: 124, visitorDays: 123 }],
    pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const signalMatcher = expect.objectContaining({ signal: expect.anything() });

function serverError(code: string, status = 500): Error {
  return Object.assign(new Error(code), { status, response: { code, detail: '' }, data: { code, detail: '' } });
}

beforeEach(() => {
  service.overview.mockReset();
  service.drilldown.mockReset();
  service.exportCsv.mockReset();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useAnalytics · URL 解析与请求边界', () => {
  it('后台解析 range / 筛选 / 维度 / 分页；管理筛选只进 drilldown', async () => {
    window.history.replaceState(
      null,
      '',
      '/admin/insights?range=90d&compare=1&country=CN&device=mobile&dimension=country&page=2&limit=50',
    );
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));

    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(service.overview).toHaveBeenCalledWith(
      { range: '90d', filters: {}, compare: true },
      signalMatcher,
    );
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(service.drilldown).toHaveBeenCalledWith(
      {
        range: '90d',
        filters: { country: 'CN', device: 'mobile' },
        dimension: 'country',
        page: 2,
        limit: 50,
        compare: true,
      },
      signalMatcher,
    );
    // 已经规范化：不写 URL、不产生多余历史条目
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('公开范围丢弃管理筛选与下钻参数，只写回合法白名单', async () => {
    window.history.replaceState(
      null,
      '',
      '/stats?range=7d&country=CN&region=CN%7Cbeijing&device=mobile&dimension=region&page=2&limit=50',
    );
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));

    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(service.overview).toHaveBeenCalledWith({ range: '7d', filters: {}, compare: true }, signalMatcher);
    expect(service.drilldown).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?range=7d');
    expect(result.current.query.dimension).toBeUndefined();
    expect(result.current.query.page).toBe(1);
    const issues = result.current.urlIssues.map((issue) => issue.param);
    expect(issues.sort()).toEqual(['country', 'device', 'dimension', 'limit', 'page', 'region']);
  });

  it('非法 range 不静默伪装：使用默认范围、记录 issue 并规范化 URL', async () => {
    window.history.replaceState(null, '', '/stats?range=999d');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));

    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(service.overview).toHaveBeenCalledWith({ range: '30d', filters: {}, compare: true }, signalMatcher);
    expect(result.current.urlIssues).toContainEqual({
      param: 'range',
      value: '999d',
      code: 'INVALID_RANGE',
    });
    expect(window.location.search).toBe('');
    expect(result.current.query.range).toBe('30d');
  });

  it('显式写出的默认值只做一次 replaceState，不新增历史条目', async () => {
    window.history.replaceState(null, '', '/admin/insights?page=1&limit=20');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    // 缺省值不落 URL，但 compare 是 canonical 显式状态：开启写 1、关闭写 0。
    expect(window.location.search).toBe('?compare=1');
  });

  it('公开范围调用管理筛选是 no-op，不写入 URL 也不发请求', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => result.current.setFilter('country', 'CN'));

    expect(window.location.search).toBe('');
    expect(service.overview).toHaveBeenCalledTimes(1);
  });
});

describe('useAnalytics · 过期响应与取消', () => {
  it('旧响应晚到不得覆盖新筛选的数据', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    const first = deferred<AnalyticsOverview>();
    const second = deferred<AnalyticsOverview>();
    service.overview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(service.overview).toHaveBeenCalledTimes(1));

    act(() => result.current.setFilter('postId', 'p2'));
    await waitFor(() => expect(service.overview).toHaveBeenCalledTimes(2));

    // 新请求先完成
    await act(async () => {
      second.resolve(overviewFixture({ metrics: { ...baseMetrics, pageViews: 222 } }));
      await second.promise;
    });
    await waitFor(() => expect(result.current.overview?.metrics.pageViews).toBe(222));

    // 旧请求后完成：必须被丢弃
    await act(async () => {
      first.resolve(overviewFixture({ metrics: { ...baseMetrics, pageViews: 999 } }));
      await first.promise;
    });

    expect(result.current.overview?.metrics.pageViews).toBe(222);
    expect(result.current.query.filters.postId).toBe('p2');
  });

  it('卸载时中止仍在进行的请求', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    service.overview.mockImplementation((_query: unknown, options: { signal?: AbortSignal }) => {
      signals.push(options.signal);
      return Promise.resolve(overviewFixture());
    });

    const { unmount } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(signals.length).toBe(1));

    unmount();

    expect(signals[0]?.aborted).toBe(true);
  });

  it('局部失败保留上一次成功数据，重试只重跑对应请求', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview
      .mockResolvedValueOnce(overviewFixture({ metrics: { ...baseMetrics, pageViews: 100 } }))
      .mockRejectedValueOnce(serverError('QUERY_FAILED', 500))
      .mockResolvedValueOnce(overviewFixture({ metrics: { ...baseMetrics, pageViews: 200 } }));
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => result.current.setFilter('postId', 'p2'));
    await waitFor(() => expect(result.current.overviewStatus).toBe('error'));

    expect(result.current.overview?.metrics.pageViews).toBe(100);
    expect(result.current.overviewError?.code).toBe('QUERY_FAILED');
    const drilldownCallsAfterFilter = service.drilldown.mock.calls.length;

    act(() => result.current.retryOverview());
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.overview?.metrics.pageViews).toBe(200);
    expect(result.current.overviewError).toBeNull();
    // 只重试总览，不重复刷新已经成功的下钻
    expect(service.drilldown.mock.calls.length).toBe(drilldownCallsAfterFilter);
  });

  it('总览与下钻独立：下钻失败不影响总览，retryDrilldown 不重刷总览', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=country');
    service.overview.mockResolvedValue(overviewFixture({ topDevices: [] }));
    service.drilldown.mockRejectedValueOnce(serverError('ADMIN_STEP_UP_REQUIRED', 403));
    const stepUpListener = vi.fn();
    const unsubscribe = onStepUpRequired(stepUpListener);

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('error'));

    expect(result.current.overviewStatus).toBe('ready');
    expect(result.current.drilldownError?.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(result.current.overview).not.toBeNull();
    expect(stepUpListener).toHaveBeenCalledTimes(1);

    const overviewCalls = service.overview.mock.calls.length;
    service.drilldown.mockResolvedValueOnce(drilldownFixture());
    act(() => result.current.retryDrilldown());
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(service.overview.mock.calls.length).toBe(overviewCalls);
    expect(result.current.drilldownError).toBeNull();
    unsubscribe();
  });
});

describe('useAnalytics · 历史导航与分页复位', () => {
  it('后退恢复 URL 状态且不新增历史条目、不重复写 URL', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => result.current.setFilter('postId', 'p2'));
    // 选中对象 = 显式下钻：canonical 里显式写出 dimension=post（刷新/后退可恢复）。
    await waitFor(() => expect(window.location.search).toBe('?compare=1&postId=p2&dimension=post'));
    const pushesAfterNavigation = pushSpy.mock.calls.length;

    // 浏览器后退：地址回到 p1（canonical 已带 compare=1 与 dimension=post），派发 popstate
    // （这次 replaceState 是测试替身，不是 hook）
    window.history.replaceState(null, '', '/admin/insights?compare=1&postId=p1&dimension=post');
    const replacesBeforeBack = replaceSpy.mock.calls.length;
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await waitFor(() => expect(result.current.query.filters.postId).toBe('p1'));
    await waitFor(() =>
      expect(service.overview).toHaveBeenLastCalledWith(
        { range: '30d', filters: { postId: 'p1' }, compare: true },
        signalMatcher,
      ),
    );
    expect(pushSpy.mock.calls.length).toBe(pushesAfterNavigation);
    // 规范 URL 已一致：后退恢复不得再写一次地址栏
    expect(replaceSpy.mock.calls.length).toBe(replacesBeforeBack);
  });

  it('切换筛选/维度时页码复位到 1', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=country&page=3');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    act(() => result.current.setFilter('country', 'US'));

    await waitFor(() =>
      expect(service.drilldown).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 1, filters: { country: 'US' } }),
        signalMatcher,
      ),
    );
    expect(result.current.query.page).toBe(1);
    expect(result.current.query.filters).toEqual({ country: 'US' });
  });

  it('postId 与 path 互斥：设置其一时移除另一个', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    // setFilter 会触发新的 overview + drilldown 请求；必须等它们落地再断言，
    // 否则请求在 act 之后完成，React 会报 "not wrapped in act(...)"。
    await act(async () => {
      result.current.setFilter('path', '/about');
    });
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    const filters: AnalyticsFilters = result.current.query.filters;
    expect(filters.path).toBe('/about');
    expect(filters.postId).toBeUndefined();
    expect(result.current.query.dimension).toBe('path');
    expect(window.location.search).toBe('?compare=1&path=%2Fabout&dimension=path');
  });
});

describe('useAnalytics · 维度与筛选契约（服务端 DIMENSION_FILTER_CONFLICT）', () => {
  it('初始 URL 冲突：显式 dimension 优先，冲突筛选被丢弃并记录 issue', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=post&path=%2Fabout');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.dimension).toBe('post');
    expect(result.current.query.filters).toEqual({});
    expect(result.current.urlIssues).toContainEqual({
      param: 'path',
      value: '/about',
      code: 'DIMENSION_FILTER_CONFLICT',
    });
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ dimension: 'post', filters: {} }),
      signalMatcher,
    );
    // 激活态必须能从地址栏恢复：即使 dimension 是默认的 post 也显式写出；
    // 冲突的 path 已被清掉，compare=1 是 canonical 的显式开启态。
    expect(window.location.search).toBe('?compare=1&dimension=post');
  });

  it('初始 URL 未写 dimension 时由筛选推导：path → path，并写回 URL', async () => {
    window.history.replaceState(null, '', '/admin/insights?path=%2Fabout');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.dimension).toBe('path');
    expect(result.current.query.filters).toEqual({ path: '/about' });
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ dimension: 'path', filters: { path: '/about' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&path=%2Fabout&dimension=path');
  });

  it('setFilter("path") 自动切换 dimension=path 并清 postId', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setFilter('path', '/about');
    });
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.dimension).toBe('path');
    expect(result.current.query.filters).toEqual({ path: '/about' });
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ dimension: 'path', filters: { path: '/about' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&path=%2Fabout&dimension=path');
  });

  it('setFilter("postId") 自动切回 dimension=post 并清 path', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=path&path=%2Fabout');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setFilter('postId', 'p1');
    });
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.dimension).toBe('post');
    expect(result.current.query.filters).toEqual({ postId: 'p1' });
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ dimension: 'post', filters: { postId: 'p1' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&postId=p1&dimension=post');
  });

  it('清除 path 筛选不反向切回 post 维度', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=path&path=%2Fabout');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setFilter('path', null);
    });
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.dimension).toBe('path');
    expect(result.current.query.filters).toEqual({});
    expect(window.location.search).toBe('?compare=1&dimension=path');
  });

  it('后退/前进恢复冲突 URL 时同样先修正再请求，不重复写地址栏', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=path&path=%2Fa');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    // 模拟历史里存在一条冲突 URL（例如旧版本分享出来的链接）。
    window.history.replaceState(null, '', '/admin/insights?dimension=post&path=%2Fb');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await waitFor(() => expect(result.current.query.dimension).toBe('post'));
    await waitFor(() => expect(result.current.query.filters).toEqual({}));
    expect(result.current.urlIssues).toContainEqual({
      param: 'path',
      value: '/b',
      code: 'DIMENSION_FILTER_CONFLICT',
    });
    await waitFor(() =>
      expect(service.drilldown).toHaveBeenLastCalledWith(
        expect.objectContaining({ dimension: 'post', filters: {} }),
        signalMatcher,
      ),
    );
    expect(window.location.search).toBe('?compare=1&dimension=post');
  });

  it('公开 setFilter 防抖：连续输入只发最后一次请求，且 overview 不带 dimension', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(service.overview).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setFilter('path', '/a');
      result.current.setFilter('path', '/ab');
      result.current.setFilter('path', '/abc');
    });
    // 防抖窗口内不应逐字请求。
    expect(service.overview).toHaveBeenCalledTimes(1);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(service.overview).toHaveBeenCalledTimes(2);
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '30d', filters: { path: '/abc' }, compare: true },
      signalMatcher,
    );
    expect(result.current.query.dimension).toBeUndefined();
    expect(result.current.query.filters).toEqual({ path: '/abc' });
    expect(window.location.search).toBe('?path=%2Fabc');
  });

  it('429 RATE_LIMITED 透传 retryAfterSeconds 且不自动循环重试', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockRejectedValueOnce(
      Object.assign(new Error('OVERVIEW_RATE_LIMITED'), {
        status: 429,
        response: {
          code: 'RATE_LIMITED',
          detail: 'OVERVIEW_RATE_LIMITED',
          retryAfterSeconds: 7,
        },
      }),
    );

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('error'));

    expect(result.current.overviewError?.code).toBe('RATE_LIMITED');
    expect(result.current.overviewError?.status).toBe(429);
    expect(result.current.overviewError?.retryAfterSeconds).toBe(7);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(service.overview).toHaveBeenCalledTimes(1);
  });

  it('503 META_UNAVAILABLE 保留覆盖不可用语义，而不是普通空数据', async () => {
    window.history.replaceState(null, '', '/stats?range=all');
    service.overview.mockRejectedValueOnce({
      status: 503,
      response: {
        code: 'META_UNAVAILABLE',
        detail: 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY',
      },
    });

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('error'));

    expect(result.current.overviewError?.code).toBe('META_UNAVAILABLE');
    expect(result.current.overviewError?.status).toBe(503);
    expect(result.current.overviewError?.detail).toBe('RANGE_ALL_REQUIRES_SOURCE_MIN_DAY');
    expect(result.current.overview).toBeNull();
    expect(service.overview).toHaveBeenCalledTimes(1);
  });
});

describe('useAnalytics · URL 筛选镜像后端校验', () => {
  it.each([
    ['postId', 'postId=p%2F1'],
    ['postId', 'postId=' + 'a'.repeat(65)],
    ['path', 'path=about'],
    ['path', 'path=%2Fa%2F..%2Fb'],
    ['path', 'path=%2Fa%5Cb'],
    ['path', 'path=%2Fa%25'],
    ['referrerOrigin', 'referrerOrigin=https%3A%2F%2Fuser%40example.com'],
    ['country', 'country=U1'],
    ['region', 'region=CN%7Cbei%2Fjing'],
    ['device', 'device=console'],
  ])('非法 %s 参数被丢弃、记录 issue，且不写回 URL', async (param, queryPart) => {
    window.history.replaceState(null, '', `/admin/insights?${queryPart}`);
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.filters[param as keyof AnalyticsFilters]).toBeUndefined();
    expect(result.current.urlIssues).toContainEqual(
      expect.objectContaining({ param, code: 'INVALID_FILTER' }),
    );
    expect(window.location.search).toBe('?compare=1');
  });

  it('合法筛选规范化：state / 请求 / URL 与后端 meta 同口径', async () => {
    window.history.replaceState(
      null,
      '',
      '/admin/insights?country=cn&region=cn%7Cbeijing&device=MOBILE&referrerOrigin=HTTPS%3A%2F%2FRef.Example.COM%2Fx%3Fy%3D1&path=%2Fposts%2F%E4%B8%AD%E6%96%87',
    );
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    const filters: AnalyticsFilters = {
      path: '/posts/中文',
      referrerOrigin: 'https://Ref.Example.COM',
      country: 'CN',
      region: 'CN|beijing',
      device: 'mobile',
    };
    expect(result.current.query.filters).toEqual(filters);
    // path 筛选未显式写 dimension 时推导为 path 维度（与服务端互斥分区一致）
    expect(result.current.query.dimension).toBe('path');
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ filters, dimension: 'path' }),
      signalMatcher,
    );

    const search = window.location.search;
    expect(search).toContain('path=%2Fposts%2F%E4%B8%AD%E6%96%87');
    expect(search).toContain('referrerOrigin=https%3A%2F%2FRef.Example.COM');
    expect(search).toContain('country=CN');
    expect(search).toContain('region=CN%7Cbeijing');
    expect(search).toContain('device=mobile');
    expect(search).toContain('dimension=path');
  });

  it('country 与 region 不一致时丢弃 region，不发出必然 400 的请求', async () => {
    window.history.replaceState(null, '', '/admin/insights?country=US&region=CN%7Cbeijing');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.filters).toEqual({ country: 'US' });
    expect(result.current.urlIssues).toContainEqual({
      param: 'region',
      value: 'CN|beijing',
      code: 'INVALID_FILTER',
    });
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ filters: { country: 'US' } }),
      signalMatcher,
    );
    // country 是下钻信号：canonical 显式带 dimension=post，刷新后仍是同一下钻上下文。
    expect(window.location.search).toBe('?compare=1&country=US&dimension=post');
  });

  it('清除非法条件后旧 issue 清空', async () => {
    window.history.replaceState(null, '', '/stats?range=999d&path=%2Fa%2F..%2Fb');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(result.current.urlIssues.length).toBeGreaterThan(0);

    await act(async () => {
      result.current.clearFilters();
    });
    await waitFor(() => expect(result.current.urlIssues).toHaveLength(0));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(window.location.search).toBe('');
  });
});

describe('useAnalytics · scope 切换与首屏稳定性', () => {
  it('admin → public 重新解析 URL：管理筛选被丢弃、公开请求不带管理参数；切回 admin 恢复默认 post 维度', async () => {
    window.history.replaceState(null, '', '/admin/insights?country=CN&range=90d');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result, rerender } = renderHook(
      ({ scope }: { scope: AnalyticsScope }) => useAnalytics({ scope }),
      { initialProps: { scope: 'admin' as AnalyticsScope } },
    );
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(result.current.query.filters).toEqual({ country: 'CN' });

    rerender({ scope: 'public' });
    await waitFor(() => expect(result.current.query.filters).toEqual({}));
    expect(result.current.query.dimension).toBeUndefined();
    expect(result.current.query.filters.country).toBeUndefined();
    expect(result.current.urlIssues).toContainEqual(
      expect.objectContaining({ param: 'country', code: 'ROLE_FILTER_IGNORED' }),
    );
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '90d', filters: {}, compare: true },
      signalMatcher,
    );
    expect(window.location.search).toBe('?range=90d');

    const drilldownCallsBeforeReturn = service.drilldown.mock.calls.length;
    rerender({ scope: 'admin' });
    await waitFor(() => expect(result.current.query.dimension).toBe('post'));
    // 公开范围写回的 URL 不带 dimension，切回 admin 也不会自动下钻：
    // 首屏只取总览，用户显式点「进入分析 / 维度项」才请求 step-up 接口。
    await waitFor(() => expect(result.current.drilldownStatus).toBe('idle'));
    expect(result.current.drilldownActive).toBe(false);
    expect(service.drilldown.mock.calls.length).toBe(drilldownCallsBeforeReturn);
    expect(result.current.query.filters).toEqual({});
  });

  it('scope 切换后即使筛选未变也必须为新 scope 重新取数（不能卡在 loading）', async () => {
    window.history.replaceState(null, '', '/insights');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result, rerender } = renderHook(
      ({ scope }: { scope: AnalyticsScope }) => useAnalytics({ scope }),
      { initialProps: { scope: 'admin' as AnalyticsScope } },
    );
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    const adminCalls = service.overview.mock.calls.length;

    rerender({ scope: 'public' });
    await waitFor(() => expect(service.overview.mock.calls.length).toBe(adminCalls + 1));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(result.current.overview).not.toBeNull();
  });

  it('SSR 首屏使用稳定默认值、渲染期不读 window（避免 hydration mismatch）', () => {
    window.history.replaceState(null, '', '/stats?range=90d&path=%2Fabout');

    function HydrationProbe({ scope }: { scope: AnalyticsScope }) {
      const { query, overviewStatus } = useAnalytics({ scope });
      return <span>{`${query.range}|${JSON.stringify(query.filters)}|${overviewStatus}`}</span>;
    }

    const html = renderToString(<HydrationProbe scope="public" />);

    expect(html).toContain('30d');
    expect(html).toContain('{}');
    expect(html).toContain('loading');
    expect(html).not.toContain('90d');
  });

  it('Drilldown DTO 保留 topDevices（类型与运行时都不省略）', () => {
    const fixture = drilldownFixture();
    expect(fixture.topDevices).toBeNull();
  });
});

describe('useAnalytics · 取消与非法 setter', () => {
  it('setLimit 非法值（<1）记录 issue 并保持原值，而不是静默改成 1', async () => {
    window.history.replaceState(null, '', '/admin/insights');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    // 首屏没有下钻信号：不会自动请求 drilldown。
    expect(service.drilldown).not.toHaveBeenCalled();

    act(() => result.current.setLimit(0));
    expect(result.current.query.limit).toBe(20);
    expect(result.current.urlIssues).toContainEqual({
      param: 'limit',
      value: '0',
      code: 'INVALID_FILTER',
    });

    act(() => result.current.setLimit(500));
    await waitFor(() => expect(result.current.query.limit).toBe(100));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(service.drilldown).not.toHaveBeenCalled();
  });

  it('PB 取消形状（isAbort）不落成 NETWORK 错误态，也不 setState', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockRejectedValue({ isAbort: true, name: 'ClientResponseError 0', status: 0 });

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(service.overview).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.overviewStatus).toBe('loading');
    expect(result.current.overviewError).toBeNull();
  });

  it('卸载后晚到的响应不得 setState（无 act 警告）', async () => {
    window.history.replaceState(null, '', '/stats');
    const pending = deferred<AnalyticsOverview>();
    service.overview.mockReturnValue(pending.promise);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { unmount } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(service.overview).toHaveBeenCalledTimes(1));
    expect(pending).toBeDefined();
    unmount();

    await act(async () => {
      pending.resolve(overviewFixture());
      await pending.promise;
      await Promise.resolve();
    });

    const actWarnings = consoleError.mock.calls.filter((call) =>
      String(call[0]).includes('not wrapped in act'),
    );
    expect(actWarnings).toHaveLength(0);
    consoleError.mockRestore();
  });
});

describe('useAnalytics · setter 冲突规则（维度 / 国家-地区）', () => {
  it('setDimension("post") 丢弃 path 筛选并记录 DIMENSION_FILTER_CONFLICT', async () => {
    window.history.replaceState(null, '', '/admin/insights?path=%2Fabout');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(result.current.query.dimension).toBe('path');

    await act(async () => {
      result.current.setDimension('post');
    });
    await waitFor(() => expect(result.current.query.dimension).toBe('post'));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.filters).toEqual({});
    expect(result.current.urlIssues).toContainEqual({
      param: 'path',
      value: '/about',
      code: 'DIMENSION_FILTER_CONFLICT',
    });
    // 请求里不能再出现「post 维度 + path 筛选」这种服务端必然 400 的组合
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ dimension: 'post', filters: {} }),
      signalMatcher,
    );
    expect(result.current.drilldownError).toBeNull();
    // 激活态写回 canonical：默认维度 post 也显式落 URL，冲突的 path 已被清掉
    expect(window.location.search).toBe('?compare=1&dimension=post');
  });

  it('setDimension("path") 丢弃 postId 筛选，与解析规则一致', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(result.current.query.dimension).toBe('post');

    await act(async () => {
      result.current.setDimension('path');
    });
    await waitFor(() => expect(result.current.query.dimension).toBe('path'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.filters).toEqual({});
    expect(result.current.urlIssues).toContainEqual({
      param: 'postId',
      value: 'p1',
      code: 'DIMENSION_FILTER_CONFLICT',
    });
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ dimension: 'path', filters: {} }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&dimension=path');
  });

  it('setDimension("country") 保留对象筛选（合法交叉下钻，不误删 postId/path）', async () => {
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setDimension('country');
    });
    await waitFor(() => expect(result.current.query.dimension).toBe('country'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    // 「某篇文章按国家下钻」是合法交叉筛选：服务端允许，这里不能为了「非 post」删掉 postId。
    expect(result.current.query.filters).toEqual({ postId: 'p1' });
    expect(result.current.urlIssues).toHaveLength(0);
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ dimension: 'country', filters: { postId: 'p1' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&postId=p1&dimension=country');
  });

  it('setFilter("path") 仍自动切 path 维度（新增冲突清理不覆盖既有联动）', async () => {
    window.history.replaceState(null, '', '/admin/insights?dimension=country&postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setFilter('path', '/about');
    });
    await waitFor(() => expect(result.current.query.dimension).toBe('path'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.filters).toEqual({ path: '/about' });
    expect(window.location.search).toBe('?compare=1&path=%2Fabout&dimension=path');
  });

  it('setFilter("country") 与现有 region 前缀不一致：丢弃 region、记 INVALID_FILTER，不发 COUNTRY_REGION_MISMATCH', async () => {
    window.history.replaceState(null, '', '/admin/insights?region=CN%7Cbeijing');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(result.current.query.filters).toEqual({ region: 'CN|beijing' });

    await act(async () => {
      result.current.setFilter('country', 'US');
    });
    await waitFor(() => expect(result.current.query.filters).toEqual({ country: 'US' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.urlIssues).toContainEqual({
      param: 'region',
      value: 'CN|beijing',
      code: 'INVALID_FILTER',
    });
    // 交给 service 的一对必须自洽：整个流程都不应出现 COUNTRY_REGION_MISMATCH 错误态
    expect(result.current.overviewError).toBeNull();
    expect(result.current.drilldownError).toBeNull();
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ filters: { country: 'US' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&country=US&dimension=post');
  });

  it('setFilter("region") 与现有 country 冲突：丢弃 country（region 自带国家前缀）', async () => {
    window.history.replaceState(null, '', '/admin/insights?country=US');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(result.current.query.filters).toEqual({ country: 'US' });

    await act(async () => {
      result.current.setFilter('region', 'CN|beijing');
    });
    await waitFor(() => expect(result.current.query.filters).toEqual({ region: 'CN|beijing' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.urlIssues).toContainEqual({
      param: 'country',
      value: 'US',
      code: 'INVALID_FILTER',
    });
    expect(result.current.drilldownError).toBeNull();
    expect(service.drilldown).toHaveBeenLastCalledWith(
      expect.objectContaining({ filters: { region: 'CN|beijing' } }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&region=CN%7Cbeijing&dimension=post');
  });

  it('country 与 region 自洽时同时保留', async () => {
    window.history.replaceState(null, '', '/admin/insights?country=CN');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    await act(async () => {
      result.current.setFilter('region', 'CN|beijing');
    });
    await waitFor(() => expect(result.current.query.filters.region).toBe('CN|beijing'));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.query.filters).toEqual({ country: 'CN', region: 'CN|beijing' });
    expect(result.current.urlIssues).toHaveLength(0);
    expect(window.location.search).toBe(
      '?compare=1&country=CN&region=CN%7Cbeijing&dimension=post',
    );
  });
});

describe('useAnalytics · scope 数据隔离（过渡帧不泄露 admin 数据）', () => {
  it('admin → public：旧 overview/drilldown 立即不可见，且不卡 loading', async () => {
    window.history.replaceState(null, '', '/admin/insights?country=CN');
    const adminOverview = overviewFixture({
      topDevices: [{ key: 'mobile', views: 900, visitorDays: 800 }],
      geo: { status: 'ready' },
      countries: [{ key: 'CN', level: 'high' }],
    });
    const publicPending = deferred<AnalyticsOverview>();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    service.overview.mockResolvedValueOnce(adminOverview).mockReturnValueOnce(publicPending.promise);
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result, rerender } = renderHook(
      ({ scope }: { scope: AnalyticsScope }) => useAnalytics({ scope }),
      { initialProps: { scope: 'admin' as AnalyticsScope } },
    );
    await waitFor(() =>
      expect(result.current.overview?.topDevices).toEqual([{ key: 'mobile', views: 900, visitorDays: 800 }]),
    );
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    rerender({ scope: 'public' });

    // 过渡帧：admin 的 topDevices / 精确 geo 不能交给 public UI
    expect(result.current.overview).toBeNull();
    expect(result.current.drilldown).toBeNull();
    expect(result.current.overviewStatus).toBe('loading');
    expect(result.current.drilldownStatus).toBe('idle');
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(service.overview).toHaveBeenCalledTimes(2));
    // 新请求还没回来：仍然不暴露旧数据
    expect(result.current.overview).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => {
      publicPending.resolve(overviewFixture());
      await publicPending.promise;
    });
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(result.current.overview?.topDevices).toBeNull();
    expect(result.current.loading).toBe(false);

    const actWarnings = consoleError.mock.calls.filter((call) =>
      String(call[0]).includes('not wrapped in act'),
    );
    expect(actWarnings).toHaveLength(0);
    consoleError.mockRestore();
  });

  it('切到 public 后请求失败也不会回退展示 admin 数据', async () => {
    window.history.replaceState(null, '', '/admin/insights');
    service.overview
      .mockResolvedValueOnce(overviewFixture({ topDevices: [{ key: 'mobile', views: 1, visitorDays: 1 }] }))
      .mockRejectedValueOnce(serverError('QUERY_FAILED', 500));
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result, rerender } = renderHook(
      ({ scope }: { scope: AnalyticsScope }) => useAnalytics({ scope }),
      { initialProps: { scope: 'admin' as AnalyticsScope } },
    );
    await waitFor(() => expect(result.current.overview?.topDevices).toHaveLength(1));

    rerender({ scope: 'public' });
    await waitFor(() => expect(result.current.overviewStatus).toBe('error'));

    expect(result.current.overview).toBeNull();
    expect(result.current.overviewError?.code).toBe('QUERY_FAILED');
    expect(result.current.drilldown).toBeNull();
    expect(result.current.drilldownStatus).toBe('idle');
  });
});

describe('useAnalytics · 公开 setFilter 防抖与 issue 合并', () => {
  it('pending 期间输入非法值：计时器触发应用旧合法快照但不得清掉新 issue', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(service.overview).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.setFilter('path', '/a'); // 合法 → 进入 pending
      result.current.setFilter('path', 'bad'); // 非法 → 立即 issue
    });

    expect(result.current.urlIssues).toContainEqual({
      param: 'path',
      value: 'bad',
      code: 'INVALID_FILTER',
    });
    // pending 尚未应用：查询条件还是空的
    expect(result.current.query.filters).toEqual({});

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(result.current.query.filters).toEqual({ path: '/a' });
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '30d', filters: { path: '/a' }, compare: true },
      signalMatcher,
    );
    // 计时器把 urlIssues 重写成 pending 快照时必须合并新 issue，不能清空
    expect(result.current.urlIssues).toContainEqual({
      param: 'path',
      value: 'bad',
      code: 'INVALID_FILTER',
    });
  });

  it('非法之后改成合法值：pending 触发时旧 issue 清空', async () => {
    window.history.replaceState(null, '', '/stats');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => {
      result.current.setFilter('path', 'bad');
    });
    expect(result.current.urlIssues).toHaveLength(1);

    act(() => {
      result.current.setFilter('path', '/ok');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });

    expect(result.current.query.filters).toEqual({ path: '/ok' });
    expect(result.current.urlIssues).toHaveLength(0);
    expect(window.location.search).toBe('?path=%2Fok');
  });
});

describe('useAnalytics · compare URL 口径（Task 9 canonical）', () => {
  it('admin 默认开启：canonical URL 显式写 compare=1，请求 compare=true', async () => {
    window.history.replaceState(null, '', '/admin/insights');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.compare).toBe(true);
    expect(service.overview).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: true },
      signalMatcher,
    );
    // 总览首屏不下钻：没有 dimension / 对象筛选就不请求 step-up 接口。
    expect(service.drilldown).not.toHaveBeenCalled();
    // canonical 显式开启态：地址栏能直接看出环比开着，刷新后仍是同一个链接。
    expect(window.location.search).toBe('?compare=1');
  });

  it('compare=1 刷新往返：解析为开启，写回仍是 compare=1，不被 normalize 静默删除', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.query.compare).toBe(true));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(service.drilldown).not.toHaveBeenCalled();

    expect(window.location.search).toBe('?compare=1');
    // 已经是 canonical：挂载时不重写地址栏，刷新往返保持同一个 URL。
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(result.current.urlIssues).toHaveLength(0);
    expect(service.overview).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: true },
      signalMatcher,
    );
  });

  it('显式 compare=0 关闭环比：请求 compare=false，URL 保留 compare=0', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=0');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.compare).toBe(false);
    expect(service.overview).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: false },
      signalMatcher,
    );
    expect(service.drilldown).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?compare=0');
    expect(result.current.urlIssues).toHaveLength(0);
  });

  it.each(['1', 'true', 'on', 'previous'])(
    'admin compare=%s 解析为开启并规范化为 compare=1',
    async (value) => {
      window.history.replaceState(null, '', `/admin/insights?compare=${value}`);
      service.overview.mockResolvedValue(overviewFixture());
      service.drilldown.mockResolvedValue(drilldownFixture());

      const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
      await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

      expect(result.current.query.compare).toBe(true);
      expect(window.location.search).toBe('?compare=1');
    },
  );

  it.each(['0', 'false', 'off'])(
    'admin compare=%s 解析为关闭并规范化为 compare=0',
    async (value) => {
      window.history.replaceState(null, '', `/admin/insights?compare=${value}`);
      service.overview.mockResolvedValue(overviewFixture());
      service.drilldown.mockResolvedValue(drilldownFixture());

      const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
      await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

      expect(result.current.query.compare).toBe(false);
      expect(window.location.search).toBe('?compare=0');
    },
  );

  it('未知 compare 值丢弃并记 INVALID_FILTER，回落到默认开启', async () => {
    window.history.replaceState(null, '', '/stats?compare=maybe');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.compare).toBe(true);
    expect(result.current.urlIssues).toContainEqual({
      param: 'compare',
      value: 'maybe',
      code: 'INVALID_FILTER',
    });
    expect(window.location.search).toBe('');
  });

  it('public 关闭态保留 compare=0：刷新往返不把用户主动关闭抹掉', async () => {
    window.history.replaceState(null, '', '/stats?compare=0');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.compare).toBe(false);
    expect(window.location.search).toBe('?compare=0');
    expect(service.overview).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: false },
      signalMatcher,
    );
    expect(result.current.urlIssues).toHaveLength(0);
  });

  it('public 允许省略开启态：compare=1 归一为省略（规则：public true 可省略）', async () => {
    window.history.replaceState(null, '', '/stats?compare=1');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(result.current.query.compare).toBe(true);
    expect(window.location.search).toBe('');
    expect(service.overview).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: true },
      signalMatcher,
    );
  });

  it('setCompare 写回 canonical URL（false→compare=0，true→compare=1）并同步请求', async () => {
    window.history.replaceState(null, '', '/admin/insights');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(window.location.search).toBe('?compare=1');

    await act(async () => {
      result.current.setCompare(false);
    });
    await waitFor(() => expect(result.current.query.compare).toBe(false));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(window.location.search).toBe('?compare=0');
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '30d', filters: {}, compare: false },
      signalMatcher,
    );

    await act(async () => {
      result.current.setCompare(true);
    });
    await waitFor(() => expect(result.current.query.compare).toBe(true));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    // 显式开启写回 1（而不是删掉参数）：刷新/后退都保留 canonical。
    expect(window.location.search).toBe('?compare=1');
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '30d', filters: {}, compare: true },
      signalMatcher,
    );
  });

  it('setCompare 非布尔入参记录 issue 且不改状态', async () => {
    window.history.replaceState(null, '', '/admin/insights');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    const calls = service.overview.mock.calls.length;

    act(() => {
      (result.current.setCompare as unknown as (value: unknown) => void)('yes');
    });

    expect(result.current.query.compare).toBe(true);
    expect(result.current.urlIssues).toContainEqual({
      param: 'compare',
      value: 'yes',
      code: 'INVALID_FILTER',
    });
    expect(service.overview.mock.calls.length).toBe(calls);
    expect(window.location.search).toBe('?compare=1');
  });

  it('public setCompare 被 scope 守卫拒绝：记 ADMIN_ONLY_PARAM，不改状态/URL，也不泄露管理筛选', async () => {
    window.history.replaceState(null, '', '/stats?compare=0&path=%2Fabc');
    service.overview.mockResolvedValue(overviewFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'public' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(result.current.query.compare).toBe(false);
    const calls = service.overview.mock.calls.length;

    act(() => {
      result.current.setCompare(true);
    });

    expect(result.current.query.compare).toBe(false);
    expect(result.current.urlIssues).toContainEqual({
      param: 'compare',
      value: 'true',
      code: 'ADMIN_ONLY_PARAM',
    });
    // 公开 URL 只保留公开白名单（compare + path），没有 dimension/page/limit 等管理参数。
    expect(window.location.search).toBe('?compare=0&path=%2Fabc');
    expect(service.overview.mock.calls.length).toBe(calls);
  });

  it('scope 切换保留关闭态 compare=0；默认开启态在 public 省略、回 admin 重新显式写 1', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=0');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result, rerender } = renderHook(
      ({ scope }: { scope: AnalyticsScope }) => useAnalytics({ scope }),
      { initialProps: { scope: 'admin' as AnalyticsScope } },
    );
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));
    expect(window.location.search).toBe('?compare=0');

    rerender({ scope: 'public' });
    await waitFor(() => expect(result.current.query.compare).toBe(false));
    expect(window.location.search).toBe('?compare=0');
    expect(service.overview).toHaveBeenLastCalledWith(
      { range: '30d', filters: {}, compare: false },
      signalMatcher,
    );

    rerender({ scope: 'admin' });
    await waitFor(() => expect(result.current.query.compare).toBe(false));
    expect(window.location.search).toBe('?compare=0');

    // 开启态：admin canonical 显式 1，public 允许省略，回 admin 再次显式 1。
    await act(async () => {
      result.current.setCompare(true);
    });
    await waitFor(() => expect(result.current.query.compare).toBe(true));
    expect(window.location.search).toBe('?compare=1');

    rerender({ scope: 'public' });
    await waitFor(() => expect(result.current.query.compare).toBe(true));
    expect(window.location.search).toBe('');

    rerender({ scope: 'admin' });
    await waitFor(() => expect(result.current.query.compare).toBe(true));
    expect(window.location.search).toBe('?compare=1');
  });
});

describe('useAnalytics · 下钻显式激活（首屏绝不自动 step-up）', () => {
  it('admin 总览首屏不请求 drilldown，也不触发 step-up 事件', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1');
    service.overview.mockResolvedValue(overviewFixture());
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    expect(service.drilldown).not.toHaveBeenCalled();
    expect(result.current.drilldownStatus).toBe('idle');
    expect(result.current.drilldownActive).toBe(false);
    expect(stepUp).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?compare=1');
    unsubscribe();
  });

  it('activateDrilldown 写入 dimension 并发起请求；deactivate 回到 idle 且停止请求', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => result.current.activateDrilldown());
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    expect(result.current.drilldownActive).toBe(true);
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ dimension: 'post', page: 1, limit: 20 }),
      signalMatcher,
    );
    // 激活态必须显式写进 URL：刷新 / 复制链接 / 后退都能恢复同一个下钻上下文。
    expect(window.location.search).toBe('?compare=1&dimension=post');

    const callsAfterActivate = service.drilldown.mock.calls.length;
    act(() => result.current.deactivateDrilldown());
    await waitFor(() => expect(result.current.drilldownStatus).toBe('idle'));
    expect(result.current.drilldownActive).toBe(false);
    // 退出必须把维度一起复位到默认 post，不能只关掉激活态。
    expect(result.current.query.dimension).toBe('post');
    expect(result.current.query.filters).toEqual({});
    expect(window.location.search).toBe('?compare=1');
    await act(async () => {
      await Promise.resolve();
    });
    expect(service.drilldown.mock.calls.length).toBe(callsAfterActivate);
  });

  it('刷新/前进恢复：URL 带 dimension 时直接进入激活态并重新请求', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1&dimension=referrer');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    expect(result.current.drilldownActive).toBe(true);
    expect(service.drilldown).toHaveBeenCalledWith(
      expect.objectContaining({ dimension: 'referrer' }),
      signalMatcher,
    );
    expect(window.location.search).toBe('?compare=1&dimension=referrer');
  });

  it('清除全部筛选回到 idle 且不再请求下钻，维度复位 post', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1&dimension=post&postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));
    // 从非默认维度进入，清空后必须同步回 post，而不是停在上一个维度。
    act(() => result.current.setDimension('referrer'));
    await waitFor(() => expect(result.current.query.dimension).toBe('referrer'));

    act(() => result.current.clearFilters());
    await waitFor(() => expect(result.current.drilldownStatus).toBe('idle'));
    expect(result.current.drilldownActive).toBe(false);
    expect(result.current.query.dimension).toBe('post');
    expect(result.current.query.filters).toEqual({});
    expect(window.location.search).toBe('?compare=1');
  });

  it('referrerOrigin 是公开总览筛选：setFilter 不自动激活下钻，也不触发 step-up', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1');
    service.overview.mockResolvedValue(overviewFixture());
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    act(() => result.current.setFilter('referrerOrigin', 'https://example.com'));
    // 等这次筛选引发的 overview 重新取数落地，避免测试结束后的 act 警告。
    await waitFor(() => expect(result.current.overviewStatus).toBe('ready'));

    // 与 parse 的激活规则一致：只有对象 / 管理维度筛选才算下钻意图。
    expect(result.current.drilldownActive).toBe(false);
    expect(result.current.drilldownStatus).toBe('idle');
    expect(result.current.query.filters).toEqual({ referrerOrigin: 'https://example.com' });
    expect(service.drilldown).not.toHaveBeenCalled();
    expect(stepUp).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?compare=1&referrerOrigin=https%3A%2F%2Fexample.com');
    unsubscribe();
  });

  it('已激活时追加 referrerOrigin 保留下钻状态，并把筛选带进请求', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1&dimension=post&postId=p1');
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockResolvedValue(drilldownFixture());

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('ready'));

    act(() => result.current.setFilter('referrerOrigin', 'https://example.com'));

    await waitFor(() =>
      expect(service.drilldown).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: { postId: 'p1', referrerOrigin: 'https://example.com' },
        }),
        signalMatcher,
      ),
    );
    expect(result.current.drilldownActive).toBe(true);
    expect(window.location.search).toContain('dimension=post');
  });

  it('旧的下钻响应晚到不得覆盖新筛选的数据', async () => {
    window.history.replaceState(null, '', '/admin/insights?compare=1&dimension=post');
    const first = deferred<AnalyticsDrilldown>();
    const second = deferred<AnalyticsDrilldown>();
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(service.drilldown).toHaveBeenCalledTimes(1));

    act(() => result.current.setFilter('country', 'CN'));
    await waitFor(() => expect(service.drilldown).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve(
        drilldownFixture({
          items: [{ key: 'CN', label: 'CN', views: 7, visitorDays: 7 }],
          pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
        }),
      );
      await second.promise;
    });
    await waitFor(() => expect(result.current.drilldown?.items[0]?.views).toBe(7));

    await act(async () => {
      first.resolve(
        drilldownFixture({
          items: [{ key: 'STALE', label: 'STALE', views: 999, visitorDays: 999 }],
          pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
        }),
      );
      await first.promise;
    });

    expect(result.current.drilldown?.items[0]?.views).toBe(7);
    expect(result.current.query.filters).toEqual({ country: 'CN' });
    expect(window.location.search).toBe('?compare=1&country=CN&dimension=post');
  });

  it('下钻 403 只触发一次 step-up 事件、保留 URL、不自动循环重试', async () => {
    window.history.replaceState(
      null,
      '',
      '/admin/insights?compare=1&dimension=post&postId=p1&country=CN',
    );
    service.overview.mockResolvedValue(overviewFixture());
    service.drilldown.mockRejectedValue(serverError('ADMIN_STEP_UP_REQUIRED', 403));
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);

    const { result } = renderHook(() => useAnalytics({ scope: 'admin' }));
    await waitFor(() => expect(result.current.drilldownStatus).toBe('error'));

    expect(result.current.drilldownError?.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(stepUp).toHaveBeenCalledTimes(1);
    // URL 保留原筛选：重验通过后回到同一个链接即可继续。
    expect(window.location.search).toBe('?compare=1&postId=p1&country=CN&dimension=post');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(service.drilldown).toHaveBeenCalledTimes(1);
    expect(stepUp).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
