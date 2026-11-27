import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * 维度浏览器（计划 Task 10 / 设计 §3.3）。
 *
 * 这里锁定两件事：
 * 1. 组件契约：四个维度切换、稳定排序、有界分页、可键盘操作的表头与分页、
 *    移动端横向可访问滚动、文章 unavailable 桶不泄漏标题、能力代码是说明而不是错误。
 * 2. 工作台契约：首屏（没有显式 dimension）绝不请求 drilldown，也不触发 step-up；
 *    用户点「进入分析 / 维度项」后才启动并把 dimension 写回 URL；分页写回 URL。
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

// jsdom 没有 canvas：图表运行时初始化失败时 TrendPanel 保留等价数据表，
// 本文件断言的是维度表与交互，不是 ECharts 绘制。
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

import DimensionExplorer from '../DimensionExplorer';
import InsightsDashboard from '../../InsightsDashboard';
import { onStepUpRequired } from '../../../../lib/step-up-recovery';
import type {
  AnalyticsDimension,
  AnalyticsDrilldown,
  AnalyticsDrilldownItem,
  AnalyticsOverview,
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

function drilldown(options: {
  range?: AnalyticsRange;
  dimension?: AnalyticsDimension;
  items?: AnalyticsDrilldownItem[];
  pagination?: AnalyticsDrilldown['pagination'];
  detail?: string;
} = {}): AnalyticsDrilldown {
  const base = overview({ range: options.range });
  return {
    ...base,
    coverage: { ...base.coverage, detail: options.detail ?? 'available' },
    meta: { ...base.meta, dimension: options.dimension ?? 'post' },
    items: options.items ?? [{ key: 'post1', label: '文章一', views: 100, visitorDays: 40 }],
    pagination: options.pagination ?? { total: 1, page: 1, limit: 20, totalPages: 1 },
  };
}

function goto(pathWithQuery: string) {
  window.history.replaceState(null, '', pathWithQuery);
}

const UNIT_ITEMS: AnalyticsDrilldownItem[] = [
  { key: 'post1', label: '文章一', views: 100, visitorDays: 40 },
  { key: 'post2', label: '文章二', views: 100, visitorDays: 30 },
  { key: 'unavailable', label: '不该出现的标题', views: 50, visitorDays: 20 },
];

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

function renderExplorer(overrides: Partial<React.ComponentProps<typeof DimensionExplorer>> = {}) {
  const props: React.ComponentProps<typeof DimensionExplorer> = {
    dimension: 'post',
    items: UNIT_ITEMS,
    pagination: { total: 3, page: 1, limit: 20, totalPages: 1 },
    active: true,
    status: 'ready',
    error: null,
    detail: 'available',
    selectedKey: null,
    onSelect: vi.fn(),
    onPage: vi.fn(),
    onSort: vi.fn(),
    onDimension: vi.fn(),
    onActivate: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  return { ...render(<DimensionExplorer {...props} />), props };
}

describe('DimensionExplorer · 维度切换与可访问表格', () => {
  it('四个维度用 tab 语义渲染，切换维度只回调维度而不拼装数据', () => {
    const { props } = renderExplorer();

    const tablist = screen.getByRole('tablist', { name: /维度/ });
    expect(tablist).toBeTruthy();
    expect(within(tablist).getByRole('tab', { name: '文章' }).getAttribute('aria-selected')).toBe('true');
    expect(within(tablist).getByRole('tab', { name: '来源' }).getAttribute('aria-selected')).toBe('false');

    fireEvent.click(within(tablist).getByRole('tab', { name: '来源' }));
    expect(props.onDimension).toHaveBeenCalledWith('referrer');

    // 键盘：方向键在选择的同时移动焦点（自动激活的 tablist）
    const activeTab = within(tablist).getByRole('tab', { name: '文章' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });
    expect(props.onDimension).toHaveBeenLastCalledWith('referrer');
  });

  it('表头可排序、aria-sort 正确，等值行保持稳定顺序（value_key 升序）', () => {
    const { props } = renderExplorer();
    const table = screen.getByRole('table', { name: /文章维度聚合明细/ });
    const labels = () =>
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => within(row).getAllByRole('rowheader')[0]?.textContent?.trim());

    const viewsHeader = within(table).getByRole('columnheader', { name: /浏览量/ });
    expect(viewsHeader.getAttribute('aria-sort')).toBe('descending');
    // 默认 views 降序：等值 100 的 post1 / post2 保持服务端的 key 升序。
    expect(labels()).toEqual(['文章一', '文章二', '已下架文章']);

    fireEvent.click(within(viewsHeader).getByRole('button'));
    expect(props.onSort).toHaveBeenCalledWith({ key: 'views', direction: 'asc' });
    expect(viewsHeader.getAttribute('aria-sort')).toBe('ascending');
    expect(labels()).toEqual(['已下架文章', '文章一', '文章二']);

    const visitorHeader = within(table).getByRole('columnheader', { name: /访客·日/ });
    fireEvent.click(within(visitorHeader).getByRole('button'));
    expect(props.onSort).toHaveBeenLastCalledWith({ key: 'visitorDays', direction: 'desc' });
    expect(visitorHeader.getAttribute('aria-sort')).toBe('descending');
    expect(labels()).toEqual(['文章一', '文章二', '已下架文章']);
  });

  it('分页按钮有边界：第 1 页禁用上一页，最后一页禁用下一页，越界不回调', () => {
    const first = renderExplorer({ pagination: { total: 45, page: 1, limit: 20, totalPages: 3 } });
    const prev = screen.getByRole('button', { name: /上一页/ }) as HTMLButtonElement;
    const next = screen.getByRole('button', { name: /下一页/ }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    fireEvent.click(next);
    expect(first.props.onPage).toHaveBeenCalledWith(2);
    cleanup();

    renderExplorer({ pagination: { total: 45, page: 3, limit: 20, totalPages: 3 } });
    const lastPrev = screen.getByRole('button', { name: /上一页/ }) as HTMLButtonElement;
    const lastNext = screen.getByRole('button', { name: /下一页/ }) as HTMLButtonElement;
    expect(lastPrev.disabled).toBe(false);
    expect(lastNext.disabled).toBe(true);
    fireEvent.click(lastNext);
    expect(screen.getByTestId('dimension-pagination').textContent).toContain('第 3 / 3 页');
  });

  it('移动端表格在可聚焦的横向滚动容器里，不把列压扁', () => {
    renderExplorer({ pagination: { total: 3, page: 1, limit: 20, totalPages: 1 } });
    const scroll = screen.getByTestId('dimension-table-scroll');
    expect(scroll.getAttribute('tabindex')).toBe('0');
    expect(scroll.getAttribute('role')).toBe('region');
    expect(scroll.className).toContain('overflow-x-auto');
    const table = screen.getByRole('table');
    expect(table.className).toContain('min-w-');
  });

  it('unavailable 桶只显示「已下架文章」，不使用 DTO 里的标题也不生成链接', () => {
    renderExplorer();
    expect(screen.queryByText('不该出现的标题')).toBeNull();
    const unavailableRow = screen
      .getAllByRole('row')
      .find((row) => row.textContent?.includes('已下架文章'))!;
    expect(unavailableRow).toBeTruthy();
    expect(within(unavailableRow).queryByRole('link')).toBeNull();
    expect(unavailableRow.querySelector('a')).toBeNull();
  });

  it('能力代码（POLICY_LIMITED / CROSS_FILTER_REQUIRES_RAW）是说明而不是可重试错误', () => {
    renderExplorer({ detail: 'POLICY_LIMITED', items: [], status: 'ready' });
    const note = screen.getByTestId('dimension-capability');
    expect(note.textContent).toContain('不支持对象下钻');
    expect(screen.queryByTestId('dimension-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();

    cleanup();
    renderExplorer({ detail: 'CROSS_FILTER_REQUIRES_RAW', items: [], status: 'ready' });
    expect(screen.getByTestId('dimension-capability').textContent).toContain('原始事件保留');
    expect(screen.queryByTestId('dimension-error')).toBeNull();
  });

  it('真实失败才给 role=alert 与手动重试（不自动重试）', async () => {
    const { props } = renderExplorer({
      items: [],
      status: 'error',
      error: { name: 'AnalyticsRequestError', message: 'boom', code: 'QUERY_FAILED', status: 500, detail: '', retryAfterSeconds: null },
    });
    expect(screen.getByTestId('dimension-error').getAttribute('role')).toBe('alert');
    fireEvent.click(screen.getByRole('button', { name: /重试维度聚合/ }));
    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });

  it('path / region 不在四个主入口时，当前维度 tab 仍可聚焦，tabpanel 语义完整', () => {
    const { props } = renderExplorer({ dimension: 'path', items: [], pagination: null });
    const tablist = screen.getByRole('tablist', { name: /维度/ });
    const pathTab = within(tablist).getByRole('tab', { name: '页面' });
    expect(pathTab.getAttribute('aria-selected')).toBe('true');
    // 漫游 tabIndex：恰好一个 0，绝不是全部 -1
    expect(pathTab.getAttribute('tabindex')).toBe('0');
    const allTabs = within(tablist).getAllByRole('tab');
    expect(allTabs).toHaveLength(5);
    expect(allTabs.filter((tab) => tab.getAttribute('tabindex') === '0')).toHaveLength(1);

    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(pathTab.getAttribute('id'));

    pathTab.focus();
    fireEvent.keyDown(pathTab, { key: 'ArrowLeft' });
    expect(props.onDimension).toHaveBeenLastCalledWith('device');

    cleanup();
    renderExplorer({ dimension: 'region', items: [], pagination: null });
    const regionTab = screen.getByRole('tab', { name: '地区' });
    expect(regionTab.getAttribute('aria-selected')).toBe('true');
    expect(regionTab.getAttribute('tabindex')).toBe('0');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(
      regionTab.getAttribute('id'),
    );
  });

  it('页内排序有可见说明；空页仍能回到第 1 页', () => {
    const { props } = renderExplorer({
      items: [],
      status: 'ready',
      pagination: { total: 45, page: 2, limit: 20, totalPages: 3 },
    });
    // rows 为空时表格不渲染，但分页控件仍在：否则用户无法从空页回到第 1 页。
    expect(screen.queryByTestId('dimension-table')).toBeNull();
    const pagination = screen.getByTestId('dimension-pagination');
    expect(pagination.textContent).toContain('第 2 / 3 页');
    const prev = within(pagination).getByRole('button', { name: /上一页/ }) as HTMLButtonElement;
    expect(prev.disabled).toBe(false);
    fireEvent.click(prev);
    expect(props.onPage).toHaveBeenCalledWith(1);
    expect(screen.getByTestId('dimension-status').textContent).toContain('可返回第 1 页');

    cleanup();
    renderExplorer();
    expect(screen.getByTestId('dimension-sort-note').textContent).toContain('当前页');
  });

  it('真实错误优先于旧能力说明：403 / 网络失败不会被 capability 藏掉', () => {
    const { props } = renderExplorer({
      detail: 'CROSS_FILTER_REQUIRES_RAW',
      items: [],
      status: 'error',
      error: {
        name: 'AnalyticsRequestError',
        message: 'step',
        code: 'ADMIN_STEP_UP_REQUIRED',
        status: 403,
        detail: '',
        retryAfterSeconds: null,
      },
    });
    const alert = screen.getByTestId('dimension-error');
    expect(alert.textContent).toContain('管理验证已过期');
    expect(screen.getByTestId('dimension-capability').textContent).toContain('上一次成功结果');
    fireEvent.click(within(alert).getByRole('button', { name: /重试维度聚合/ }));
    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('DimensionExplorer · 工作台首屏与激活', () => {
  it('首屏不请求 drilldown，也不触发 step-up；URL 保持 canonical', async () => {
    goto('/admin/insights?compare=1');
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(overviewMock).toHaveBeenCalledTimes(1);
    expect(drilldownMock).not.toHaveBeenCalled();
    expect(stepUp).not.toHaveBeenCalled();
    expect(screen.getByTestId('dimension-idle')).toBeTruthy();
    expect(window.location.search).toBe('?compare=1');
    unsubscribe();
  });

  it('点「进入分析」才启动：请求带 dimension=post，并把状态写回 URL', async () => {
    goto('/admin/insights?compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('dimension-idle')).toBeTruthy();
    fireEvent.click(screen.getByTestId('dimension-activate'));

    await waitFor(() => expect(drilldownMock).toHaveBeenCalledTimes(1));
    expect(drilldownMock).toHaveBeenCalledWith(
      expect.objectContaining({ range: '30d', dimension: 'post', page: 1, limit: 20 }),
      expect.anything(),
    );
    await waitFor(() => expect(window.location.search).toBe('?compare=1&dimension=post'));
    expect(await screen.findByRole('table', { name: /文章维度聚合明细/ })).toBeTruthy();
  });

  it('切换维度写回 URL；分页写回 page 并重新请求', async () => {
    goto('/admin/insights?compare=1&dimension=post');
    drilldownMock.mockImplementation((request: { dimension?: AnalyticsDimension; page?: number }) =>
      Promise.resolve(
        drilldown({
          dimension: request.dimension,
          pagination: { total: 45, page: request.page ?? 1, limit: 20, totalPages: 3 },
        }),
      ),
    );
    render(<InsightsDashboard />);

    expect(await screen.findByRole('table', { name: /文章维度聚合明细/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '来源' }));

    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ dimension: 'referrer' }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(window.location.search).toBe('?compare=1&dimension=referrer'));

    fireEvent.click(screen.getByRole('button', { name: /下一页/ }));
    await waitFor(() =>
      expect(drilldownMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 2 }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(window.location.search).toBe('?compare=1&dimension=referrer&page=2'));
  });

  it('「退出维度分析」回到 idle 并停止请求，URL 不再保留下钻参数', async () => {
    goto('/admin/insights?compare=1&dimension=post&postId=post1');
    render(<InsightsDashboard />);

    expect(await screen.findByRole('table', { name: /文章维度聚合明细/ })).toBeTruthy();
    const callsBeforeExit = drilldownMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('drilldown-exit'));

    await waitFor(() => expect(screen.getByTestId('dimension-idle')).toBeTruthy());
    expect(window.location.search).toBe('?compare=1');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(drilldownMock.mock.calls.length).toBe(callsBeforeExit);
  });

  it('90 天跨维能力边界：显示说明而不是伪环比，也不提供重试', async () => {
    goto('/admin/insights?range=90d&compare=1&dimension=post&country=CN');
    drilldownMock.mockResolvedValue(
      drilldown({ range: '90d', detail: 'CROSS_FILTER_REQUIRES_RAW', items: [] }),
    );
    render(<InsightsDashboard />);

    const note = await screen.findByTestId('dimension-capability');
    expect(note.textContent).toContain('原始事件保留');
    expect(screen.queryByTestId('dimension-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /重试维度聚合/ })).toBeNull();
  });

  it('作者权限：不渲染维度分析，也绝不请求 drilldown', async () => {
    authState.role = 'author';
    goto('/admin/insights?compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.queryByTestId('dimension-explorer')).toBeNull();
    expect(screen.queryByRole('tablist', { name: /维度/ })).toBeNull();
    expect(drilldownMock).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(drilldownMock).not.toHaveBeenCalled();
  });

  it('点公开来源总览不激活下钻：referrerOrigin 与 parse 激活规则一致，不触发 step-up', async () => {
    goto('/admin/insights?compare=1');
    const stepUp = vi.fn();
    const unsubscribe = onStepUpRequired(stepUp);
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.getByTestId('dimension-idle')).toBeTruthy();
    expect(drilldownMock).not.toHaveBeenCalled();

    const sourceCard = await screen.findByRole('region', { name: /访问来源/ });
    fireEvent.click(within(sourceCard).getByRole('button', { name: /example\.com/ }));

    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('referrerOrigin')).toBe(
        'https://example.com',
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    // 公开来源筛选不是下钻意图：不请求 step-up 接口，也不在 URL 里写 dimension。
    expect(drilldownMock).not.toHaveBeenCalled();
    expect(stepUp).not.toHaveBeenCalled();
    expect(window.location.search).not.toContain('dimension=');
    expect(screen.getByTestId('dimension-idle')).toBeTruthy();
    unsubscribe();
  });

  it('退出维度分析后维度复位到 post、回到 idle（URL 不再带 dimension / 筛选）', async () => {
    goto('/admin/insights?compare=1&dimension=referrer&referrerOrigin=https%3A%2F%2Fexample.com');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('drilldown-exit')).toBeTruthy();
    fireEvent.click(screen.getByTestId('drilldown-exit'));

    await waitFor(() => expect(screen.getByTestId('dimension-idle')).toBeTruthy());
    expect(window.location.search).toBe('?compare=1');
    const tablist = screen.getByRole('tablist', { name: /维度/ });
    expect(within(tablist).getByRole('tab', { name: '文章' }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });
});
