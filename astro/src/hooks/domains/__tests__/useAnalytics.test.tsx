import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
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
      '/admin/insights?range=90d&country=CN&device=mobile&dimension=country&page=2&limit=50',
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
    expect(window.location.search).toBe('');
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
    await waitFor(() => expect(window.location.search).toBe('?postId=p2'));
    const pushesAfterNavigation = pushSpy.mock.calls.length;

    // 浏览器后退：地址回到 p1，派发 popstate（这次 replaceState 是测试替身，不是 hook）
    window.history.replaceState(null, '', '/admin/insights?postId=p1');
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
    expect(window.location.search).toBe('?path=%2Fabout&dimension=path');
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
    // 默认维度 post 不落 URL，冲突的 path 已被清掉。
    expect(window.location.search).toBe('');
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
    expect(window.location.search).toBe('?path=%2Fabout&dimension=path');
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
    expect(window.location.search).toBe('?path=%2Fabout&dimension=path');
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
    expect(window.location.search).toBe('?postId=p1');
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
    expect(window.location.search).toBe('?dimension=path');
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
    expect(window.location.search).toBe('');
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
