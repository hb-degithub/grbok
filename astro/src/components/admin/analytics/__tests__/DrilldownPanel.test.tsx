import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * 维度对象详情（计划 Task 10 / 设计 §3.3、§9.1）。
 *
 * 锁定：
 * 1. 文章 / 来源 / 国家地区 / 设备共用同一详情框架：对象标题、当前筛选与窗口、
 *    单对象趋势（复用 TrendPanel）、关联维度分布、返回上级。
 * 2. published 文章才有站内链接；unavailable 桶绝不显示标题、绝不生成链接。
 * 3. 90 天跨维（CROSS_FILTER_REQUIRES_RAW）是能力说明，不是可重试失败，也不给伪环比。
 * 4. 工作台：post → country → device 交叉筛选写回同一个 URL；来源筛选保留文章；
 *    后退恢复原筛选；step-up 403 只触发一次既有重验事件、保留 URL、不循环重试。
 */

const { overviewMock, drilldownMock, authState, breakpoint } = vi.hoisted(() => ({
  overviewMock: vi.fn(),
  drilldownMock: vi.fn(),
  authState: { role: 'admin' as 'author' | 'admin' | 'super_admin' | 'reader' | null, isLoading: false },
  breakpoint: { isMobile: false, isTablet: false, isDesktop: true },
}));

vi.mock('../../../../lib/services/analyticsService', () => ({
  analyticsService: {
    overview: overviewMock,
    drilldown: drilldownMock,
    exportCsv: vi.fn(),
  },
}));

const ROLE_RANK: Record<string, number> = { reader: 0, author: 1, admin: 2, super_admin: 3 };

vi.mock('../../../../hooks/useAdminAuth', () => ({
  useAdminAuth: () => ({
    isAuthenticated: authState.role !== null,
    isLoading: authState.isLoading,
    user: authState.role ? { id: 'u1', name: 'HB', email: 'hb@example.com', role: authState.role } : null,
    role: authState.role,
    hasPermission: (required: string) => (ROLE_RANK[authState.role ?? 'reader'] ?? 0) >= (ROLE_RANK[required] ?? 0),
  }),
  useAdminLogout: () => ({ logout: vi.fn() }),
}));

vi.mock('../../../../hooks/useBreakpoint', () => ({
  default: () => ({
    ...breakpoint,
    currentBreakpoint: breakpoint.isMobile ? 'mobile' : 'desktop',
    prefersReducedMotion: true,
  }),
}));

vi.mock('../../../../lib/echarts-core', () => ({
  initChart: () => null,
  chartTokens: () => ({
    surface: '#f9fbfc',
    ink: '#0f1720',
    ink2: '#3c4a55',
    ink3: '#56646f',
    line: '#ccd6dd',
    lineStrong: '#a6b3bd',
    lineSoft: '#dde4e9',
    accent: '#0b6382',
    accentInk: '#084a61',
    danger: '#b42318',
    warning: '#7a5200',
    success: '#0d6b46',
    mono: 'monospace',
  }),
  watchTheme: () => () => {},
  isReducedMotion: () => true,
  withAlpha: (color: string) => color,
}));

import DrilldownPanel from '../DrilldownPanel';
import InsightsDashboard from '../../InsightsDashboard';
import { onStepUpRequired } from '../../../../lib/step-up-recovery';
import type {
  AnalyticsDrilldown,
  AnalyticsOverview,
  AnalyticsQueryState,
  AnalyticsRange,
} from '../../../../lib/analytics/types';

const DAY_MS = 86_400_000;
const END_DAY = '2026-11-27';
const GENERATED_AT = '2026-11-27T05:30:00.000Z';

function daySeries(days: number, endDay = END_DAY) {
  const end = Date.parse(`${endDay}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) => {
    const bucket = new Date(end - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    return {
      bucket,
      pageViews: 10 + index,
      visitorDays: 5 + (index % 3),
      complete: bucket !== endDay,
    };
  });
}

function overview(options: { range?: AnalyticsRange; compare?: boolean } = {}): AnalyticsOverview {
  const range = options.range ?? '30d';
  const series = daySeries(3);
  return {
    meta: {
      range,
      fromDay: series[0]!.bucket,
      toDay: END_DAY,
      from: `${series[0]!.bucket}T00:00:00.000Z`,
      toExclusive: `${END_DAY}T16:00:00.000Z`,
      compare: options.compare ?? true,
      previous: null,
      timezone: 'Asia/Shanghai',
      generatedAt: GENERATED_AT,
      filters: {},
      dimension: null,
      scope: 'admin',
    },
    coverage: {
      mode: 'raw',
      timezone: 'Asia/Shanghai',
      sourceMinDay: '2026-01-01',
      rawFromDay: '2026-01-01',
      rawStartDay: '2026-01-01',
      lastFinalizedDay: '2026-11-26',
      windowStartDay: series[0]!.bucket,
      windowEndDay: END_DAY,
      metricEndDay: END_DAY,
      coveredDays: series.length,
      missingDays: [],
      partial: false,
      detail: 'available',
    },
    metrics: {
      pageViews: 1200,
      visitorDays: 400,
      averageDaily: 40,
      completeDayAverage: 41.4,
      coveredDayAverage: 40,
      todayPartial: 10,
      interactions: 12,
    },
    compare: { available: true, baseline: 30, delta: 11.4, reason: null },
    series,
    countries: [{ key: 'CN', level: 'high' }],
    smallCountryCount: 0,
    geo: { status: 'ready' },
    availability: { views: true, interactions: true, geo: true },
    topPosts: [{ key: 'post1', title: '文章一', slug: 'post-one', views: 100, visitorDays: 40 }],
    topReferrers: [{ key: 'https://example.com', views: 20 }],
    topDevices: [
      { key: 'desktop', views: 60, visitorDays: 20 },
      { key: 'mobile', views: 30, visitorDays: 12 },
    ],
  };
}

function drilldown(
  options: Partial<AnalyticsDrilldown> & { detail?: string; range?: AnalyticsRange } = {},
): AnalyticsDrilldown {
  const base = overview({ range: options.range });
  return {
    ...base,
    coverage: { ...base.coverage, detail: options.detail ?? 'available' },
    meta: { ...base.meta, dimension: 'post', filters: {} },
    items: [{ key: 'post1', label: '文章一', views: 100, visitorDays: 40 }],
    pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
    ...options,
  } as AnalyticsDrilldown;
}

function queryState(overrides: Partial<AnalyticsQueryState> = {}): AnalyticsQueryState {
  return {
    range: '30d',
    filters: {},
    dimension: 'post',
    page: 1,
    limit: 20,
    compare: true,
    ...overrides,
  };
}

function goto(pathWithQuery: string) {
  window.history.replaceState(null, '', pathWithQuery);
}

beforeEach(() => {
  authState.role = 'admin';
  authState.isLoading = false;
  breakpoint.isMobile = false;
  breakpoint.isDesktop = true;
  overviewMock.mockImplementation((request: { range?: AnalyticsRange; compare?: boolean }) =>
    Promise.resolve(overview({ range: request.range, compare: request.compare })),
  );
  drilldownMock.mockResolvedValue(drilldown());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  goto('/');
});

/** 等 TrendPanel 的惰性图表运行时 effect 落地，避免 act 警告（断言的是表格/交互）。 */
async function flushTrendPanel() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderPanel(overrides: Partial<React.ComponentProps<typeof DrilldownPanel>> = {}) {
  const props: React.ComponentProps<typeof DrilldownPanel> = {
    query: queryState({ filters: { postId: 'post1' } }),
    drilldown: drilldown(),
    status: 'ready',
    error: null,
    onFilter: vi.fn(),
    onBack: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  return { ...render(<DrilldownPanel {...props} />), props };
}

describe('DrilldownPanel · 对象详情框架', () => {
  it('published 文章：标题 + 站内链接 + 当前筛选 / 窗口 + 单对象趋势', async () => {
    const { props } = renderPanel();
    await flushTrendPanel();

    const object = screen.getByTestId('drilldown-object');
    expect(object.textContent).toContain('文章一');
    const link = screen.getByRole('link', { name: /文章一/ });
    expect(link.getAttribute('href')).toBe('/posts/post-one');

    const context = screen.getByTestId('drilldown-context');
    expect(context.textContent).toContain('近 30 天');
    expect(context.textContent).toContain('文章');
    // 复用 TrendPanel：等价数据表在
    expect(screen.getByRole('table', { name: /访问趋势数据/ })).toBeTruthy();

    fireEvent.click(screen.getByTestId('drilldown-back'));
    expect(props.onBack).toHaveBeenCalledTimes(1);
  });

  it('unavailable 桶：只显示「已下架文章」，不泄漏标题也不生成链接', async () => {
    renderPanel({
      query: queryState({ filters: { postId: 'unavailable' } }),
      drilldown: drilldown({
        topPosts: [{ key: 'unavailable', title: '不该出现的标题', slug: '', views: 9, visitorDays: 4 }],
        items: [{ key: 'unavailable', label: '已下架文章', views: 9, visitorDays: 4 }],
      }),
    });
    await flushTrendPanel();

    expect(screen.getByTestId('drilldown-object').textContent).toContain('已下架文章');
    expect(screen.queryByText('不该出现的标题')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('drilldown-object').querySelector('a')).toBeNull();
  });

  it('关联维度分布可继续交叉筛选（不含当前维度），国家只给热度档位', async () => {
    const { props } = renderPanel();
    await flushTrendPanel();

    const distributions = screen.getByTestId('drilldown-distributions');
    expect(within(distributions).getByText('来源分布')).toBeTruthy();
    expect(within(distributions).getByText('国家 / 地区分布')).toBeTruthy();
    expect(within(distributions).getByText('设备分布')).toBeTruthy();
    // 当前维度是文章：关联分布里不再重复「内容分布」
    expect(within(distributions).queryByText('内容分布')).toBeNull();

    fireEvent.click(within(distributions).getByRole('button', { name: /CN/ }));
    expect(props.onFilter).toHaveBeenCalledWith('country', 'CN');

    fireEvent.click(within(distributions).getByRole('button', { name: /手机/ }));
    expect(props.onFilter).toHaveBeenCalledWith('device', 'mobile');

    fireEvent.click(within(distributions).getByRole('button', { name: /example\.com/ }));
    expect(props.onFilter).toHaveBeenCalledWith('referrerOrigin', 'https://example.com');
    // 国家分布不显示精确计数（只显示档位）
    expect(within(distributions).getByText(/公开统计只提供热度档位/)).toBeTruthy();
  });

  it('90 天跨维：明确说明上一周期早于原始保留边界，不显示伪环比、不提供重试', async () => {
    renderPanel({
      query: queryState({ range: '90d', filters: { postId: 'post1', country: 'CN' } }),
      drilldown: drilldown({
        range: '90d',
        detail: 'CROSS_FILTER_REQUIRES_RAW',
        compare: { available: false, baseline: null, delta: null, reason: null },
        series: [],
        previousSeries: [],
        items: [],
      }),
    });
    await flushTrendPanel();

    const capability = screen.getByTestId('drilldown-capability');
    expect(capability.textContent).toMatch(/上一周期/);
    expect(capability.textContent).toMatch(/保留/);
    expect(capability.textContent).not.toMatch(/[+]\d/);
    expect(screen.queryByTestId('drilldown-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('step-up 403：说明需要重新验证，不自动重试（也不渲染可循环点击的重试按钮）', async () => {
    renderPanel({
      drilldown: null,
      status: 'error',
      error: {
        name: 'AnalyticsRequestError',
        message: 'step up required',
        code: 'ADMIN_STEP_UP_REQUIRED',
        status: 403,
        detail: '',
        retryAfterSeconds: null,
      },
    });
    await flushTrendPanel();

    const alert = screen.getByTestId('drilldown-error');
    expect(alert.textContent).toContain('管理验证已过期，请重新验证后再试');
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('受限窗口（views 真实可用 + detail 是能力边界）且 topPosts 无对象：只说无法确认标题/链接', async () => {
    renderPanel({
      query: queryState({ filters: { postId: 'post9' } }),
      drilldown: drilldown({
        detail: 'CROSS_FILTER_REQUIRES_RAW',
        topPosts: [],
        items: [],
      }),
    });
    await flushTrendPanel();

    const panel = screen.getByTestId('drilldown-panel');
    // views 仍然是 true：不能因为 topPosts 没返回就断言文章已下架/不可下钻。
    expect(panel.getAttribute('data-unconfirmed')).toBe('true');
    expect(panel.getAttribute('data-unavailable')).toBe('false');

    const object = screen.getByTestId('drilldown-object');
    expect(object.textContent).toContain('文章对象');
    expect(object.textContent).not.toContain('已发布');
    expect(object.textContent).not.toContain('不可下钻');
    expect(object.textContent).not.toContain('不公开标题');
    expect(screen.queryByText(/没有已发布匹配/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/当前窗口没有该对象的可用聚合数据，无法确认标题与链接/)).toBeTruthy();
    // 能力说明保留（能力边界不是失败），并且不是可重试错误。
    expect(screen.getByTestId('drilldown-capability').textContent).toContain('保留');
    expect(screen.queryByTestId('drilldown-error')).toBeNull();

    cleanup();
    // availability.views=false 同样无法确认标题：绝不说「没有已发布匹配」。
    renderPanel({
      query: queryState({ filters: { postId: 'post9' } }),
      drilldown: drilldown({
        availability: { views: false, interactions: true, geo: true },
        topPosts: [],
        items: [],
      }),
    });
    await flushTrendPanel();
    expect(screen.getByText(/无法确认标题与链接/)).toBeTruthy();
    expect(screen.queryByText(/没有已发布匹配/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('403 / 网络错误优先于旧能力说明：错误可见，能力说明标为上一次结果', async () => {
    renderPanel({
      query: queryState({ filters: { postId: 'post1' } }),
      drilldown: drilldown({ detail: 'CROSS_FILTER_REQUIRES_RAW' }),
      status: 'error',
      error: {
        name: 'AnalyticsRequestError',
        message: 'step up required',
        code: 'ADMIN_STEP_UP_REQUIRED',
        status: 403,
        detail: '',
        retryAfterSeconds: null,
      },
    });
    await flushTrendPanel();

    const alert = screen.getByTestId('drilldown-error');
    expect(alert.textContent).toContain('管理验证已过期');
    // 旧响应的 capability 不能把 step-up 过期藏掉；它同时可见并注明是上一次的结果。
    expect(screen.getByTestId('drilldown-capability').textContent).toContain('上一次成功结果');
    // step-up 过期不给可循环点击的重试按钮（错误块里没有重试，其他模块的重试不受影响）
    expect(within(alert).queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('非文章对象没有「已发布」徽标（国家 / 设备 / 来源只是对象标签）', async () => {
    renderPanel({
      query: queryState({ dimension: 'country', filters: { country: 'CN' } }),
      drilldown: drilldown({ meta: { ...drilldown().meta, dimension: 'country' } }),
    });
    await flushTrendPanel();

    const object = screen.getByTestId('drilldown-object');
    expect(object.textContent).toContain('CN');
    expect(object.textContent).not.toContain('已发布');
  });

  it('加载中不把旧数据标题配给新对象：标题先显示「更新中」', async () => {
    renderPanel({
      query: queryState({ filters: { postId: 'post2' } }),
      status: 'loading',
      drilldown: drilldown({
        topPosts: [{ key: 'post2', title: '文章二', slug: 'post-two', views: 5, visitorDays: 3 }],
      }),
    });
    await flushTrendPanel();

    const panel = screen.getByTestId('drilldown-panel');
    expect(panel.getAttribute('data-provisional')).toBe('true');
    expect(screen.getByTestId('drilldown-updating')).toBeTruthy();
    // 上一份数据可能属于另一个对象：加载期间不展示它的标题，也不生成链接。
    expect(screen.queryByText('文章二')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('drilldown-object').textContent).toContain('更新中');
  });
});

describe('InsightsDashboard · 对象下钻与交叉筛选', () => {
  it('post → country → device：同一个请求同时包含文章、国家与设备', async () => {
    goto('/admin/insights?compare=1&dimension=post');
    render(<InsightsDashboard />);

    const table = await screen.findByRole('table', { name: /文章维度聚合明细/ });
    fireEvent.click(within(table).getByRole('button', { name: /查看 文章一 明细/ }));

    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ dimension: 'post', filters: { postId: 'post1' } }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(window.location.search).toBe('?compare=1&postId=post1&dimension=post'));

    const distributions = await screen.findByTestId('drilldown-distributions');
    fireEvent.click(within(distributions).getByRole('button', { name: /CN/ }));
    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ filters: { postId: 'post1', country: 'CN' } }),
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(window.location.search).toBe('?compare=1&postId=post1&country=CN&dimension=post'),
    );

    fireEvent.click(within(distributions).getByRole('button', { name: /手机/ }));
    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: { postId: 'post1', country: 'CN', device: 'mobile' },
        }),
        expect.anything(),
      ),
    );
    expect(window.location.search).toBe(
      '?compare=1&postId=post1&country=CN&device=mobile&dimension=post',
    );
  });

  it('切换来源筛选保留文章对象', async () => {
    goto('/admin/insights?compare=1&postId=post1&dimension=post');
    render(<InsightsDashboard />);

    const distributions = await screen.findByTestId('drilldown-distributions');
    fireEvent.click(within(distributions).getByRole('button', { name: /example\.com/ }));

    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: { postId: 'post1', referrerOrigin: 'https://example.com' },
          dimension: 'post',
        }),
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(window.location.search).toBe(
        '?compare=1&postId=post1&referrerOrigin=https%3A%2F%2Fexample.com&dimension=post',
      ),
    );
  });

  it('后退恢复原筛选：旧 URL 的条件重新生效，旧响应不得覆盖', async () => {
    goto('/admin/insights?compare=1&dimension=post');
    render(<InsightsDashboard />);

    const table = await screen.findByRole('table', { name: /文章维度聚合明细/ });
    fireEvent.click(within(table).getByRole('button', { name: /查看 文章一 明细/ }));
    await waitFor(() =>
      expect(window.location.search).toBe('?compare=1&postId=post1&dimension=post'),
    );

    const distributions = await screen.findByTestId('drilldown-distributions');
    fireEvent.click(within(distributions).getByRole('button', { name: /CN/ }));
    await waitFor(() => expect(window.location.search).toContain('country=CN'));

    // 浏览器后退：回到只选文章的那条历史
    act(() => {
      window.history.replaceState(null, '', '/admin/insights?compare=1&postId=post1&dimension=post');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ filters: { postId: 'post1' } }),
        expect.anything(),
      ),
    );
    expect(window.location.search).toBe('?compare=1&postId=post1&dimension=post');
  });

  it('「返回上级」回到维度列表：只清掉对象筛选，保留时间范围与维度', async () => {
    goto('/admin/insights?compare=1&postId=post1&dimension=post');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('drilldown-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('drilldown-back'));

    await waitFor(() => expect(screen.queryByTestId('drilldown-panel')).toBeNull());
    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ dimension: 'post', filters: {} }),
        expect.anything(),
      ),
    );
    expect(window.location.search).toBe('?compare=1&dimension=post');
    // 回到维度列表：表格仍在，筛选被清掉
    expect(await screen.findByRole('table', { name: /文章维度聚合明细/ })).toBeTruthy();
  });

  it('下钻 403：触发一次既有 step-up 事件、保留 URL、不自动重试', async () => {
    goto('/admin/insights?compare=1&dimension=post&postId=post1&country=CN');
    // 与 PocketBase SDK 真实形状一致：403 + response.data.code（isStepUpRequired 认这一种）。
    drilldownMock.mockRejectedValue(
      Object.assign(new Error('ADMIN_STEP_UP_REQUIRED'), {
        code: 'ADMIN_STEP_UP_REQUIRED',
        status: 403,
        response: { data: { code: 'ADMIN_STEP_UP_REQUIRED' } },
      }),
    );
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);
    render(<InsightsDashboard />);

    await waitFor(() => expect(stepUp).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('drilldown-error')).toBeTruthy();
    expect(window.location.search).toBe('?compare=1&postId=post1&country=CN&dimension=post');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(drilldownMock).toHaveBeenCalledTimes(1);
    expect(stepUp).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('总览失败时下钻模块仍独立可用（模块级降级，不整页空白）', async () => {
    goto('/admin/insights?compare=1&dimension=post&postId=post1');
    overviewMock.mockRejectedValue(
      Object.assign(new Error('boom'), { code: 'QUERY_FAILED', status: 500 }),
    );
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('overview-error')).toBeTruthy();
    expect(await screen.findByTestId('drilldown-panel')).toBeTruthy();
    expect(drilldownMock).toHaveBeenCalledTimes(1);
  });
});
