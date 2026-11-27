import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { AnalyticsOverview, AnalyticsRange } from '../../../lib/analytics/types';

/**
 * 后台数据洞察工作台 `/admin/insights`（计划 Task 9 / 设计 §3.2、§6.2、§8）。
 *
 * 这里锁定的是页面行为，不是源码文本：
 * 1. 真实 `useAnalytics({ scope })` 执行：URL 是唯一事实来源，刷新/前进/后退都从
 *    地址栏恢复，绝不出现「本地筛选状态与 URL 打架」；
 * 2. 作者（author）保留总览阅读权限，但管理筛选 / 下钻 / 导出不渲染，且请求里
 *    既没有 country/region/device，也不会打 drilldown —— 管理数据不会泄露给作者；
 * 3. 管理员（admin/super_admin）用 admin scope：URL canonical 显式 `compare=1/0`，
 *    交叉筛选、对象下钻与 CSV 导出都是真实能力（下钻 / 导出仍由服务端强制 step-up）；
 * 4. 复用 MetricReadouts / TrendPanel：指标口径、覆盖率、趋势等价表格都在。
 */

const { overviewMock, drilldownMock, exportMock, authState, breakpoint } = vi.hoisted(() => ({
  overviewMock: vi.fn(),
  drilldownMock: vi.fn(),
  exportMock: vi.fn(),
  authState: { role: 'admin' as 'author' | 'admin' | 'super_admin' | 'reader' | null, isLoading: false },
  breakpoint: { isMobile: false, isTablet: false, isDesktop: true },
}));

vi.mock('../../../lib/services/analyticsService', () => ({
  analyticsService: {
    overview: overviewMock,
    drilldown: drilldownMock,
    exportCsv: exportMock,
  },
}));

const ROLE_RANK: Record<string, number> = { reader: 0, author: 1, admin: 2, super_admin: 3 };

vi.mock('../../../hooks/useAdminAuth', () => ({
  useAdminAuth: () => ({
    isAuthenticated: authState.role !== null,
    isLoading: authState.isLoading,
    user: authState.role ? { id: 'u1', name: 'HB', email: 'hb@example.com', role: authState.role } : null,
    role: authState.role,
    hasPermission: (required: string) => (ROLE_RANK[authState.role ?? 'reader'] ?? 0) >= (ROLE_RANK[required] ?? 0),
  }),
  useAdminLogout: () => ({ logout: vi.fn() }),
}));

vi.mock('../../../hooks/useBreakpoint', () => ({
  default: () => ({
    ...breakpoint,
    currentBreakpoint: breakpoint.isMobile ? 'mobile' : 'desktop',
    prefersReducedMotion: true,
  }),
}));

// jsdom 没有 canvas：图表运行时替换成「初始化失败」，TrendPanel 会保留等价数据表，
// 这里要断言的是表格与指标，不是 ECharts 绘制。
vi.mock('../../../lib/echarts-core', () => ({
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

import InsightsDashboard from '../InsightsDashboard';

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

function overview(options: {
  range?: AnalyticsRange;
  filters?: Record<string, string>;
  compare?: boolean;
  viewsAvailable?: boolean;
  interactionsAvailable?: boolean;
} = {}): AnalyticsOverview {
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
      filters: options.filters ?? {},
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
    availability: {
      views: options.viewsAvailable ?? true,
      interactions: options.interactionsAvailable ?? true,
      geo: true,
    },
    topPosts: [{ key: 'post1', title: '文章一', slug: 'post-one', views: 100, visitorDays: 40 }],
    topReferrers: [{ key: 'https://example.com', views: 20 }],
    topDevices: [
      { key: 'desktop', views: 60, visitorDays: 20 },
      { key: 'mobile', views: 30, visitorDays: 12 },
    ],
  };
}

function drilldownFor(options: { range?: AnalyticsRange; dimension?: string } = {}) {
  return {
    ...overview({ range: options.range }),
    meta: {
      ...overview({ range: options.range }).meta,
      dimension: options.dimension ?? 'post',
    },
    items: [
      { key: 'post1', label: '文章一', views: 100, visitorDays: 40 },
    ],
    pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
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
  overviewMock.mockImplementation((request: { range?: AnalyticsRange; filters?: Record<string, string>; compare?: boolean }) =>
    Promise.resolve(
      overview({
        range: request.range,
        filters: request.filters,
        compare: request.compare,
      }),
    ),
  );
  drilldownMock.mockResolvedValue(drilldownFor());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  goto('/');
});

describe('InsightsDashboard · 管理员（admin / super_admin）', () => {
  it('用 admin scope 取数，canonical URL 显式 compare=1；首屏不下钻、只给入口', async () => {
    goto('/admin/insights?range=7d&compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();

    expect(overviewMock).toHaveBeenCalledWith(
      { range: '7d', filters: {}, compare: true },
      expect.anything(),
    );
    // Task 10：首屏没有显式下钻信号，绝不自动请求 step-up 接口、也不弹二次验证。
    expect(drilldownMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('dimension-idle')).toBeTruthy();

    // 管理员才有：地区 / 设备交叉筛选、维度入口、导出
    expect(screen.getByLabelText('设备')).toBeTruthy();
    expect(screen.getByLabelText('地区')).toBeTruthy();
    expect(screen.getByTestId('dimension-explorer')).toBeTruthy();
    // Task 11：导出面板只对管理员渲染，且绝不自动导出。
    expect(screen.getByTestId('export-panel')).toBeTruthy();
    expect(screen.getByTestId('export-button')).toBeTruthy();
    expect(exportMock).not.toHaveBeenCalled();
    // 设备分布属于管理数据，管理员可见
    expect(screen.getByText('设备分布')).toBeTruthy();
    // canonical 仍是总览链接，没有被下钻参数污染
    expect(window.location.search).toBe('?range=7d&compare=1');
  });

  it('显式进入下钻后被 step-up 拒绝：按真实错误说明，不提供虚假数据', async () => {
    goto('/admin/insights?range=7d&compare=1&dimension=post');
    drilldownMock.mockRejectedValue(
      Object.assign(new Error('ADMIN_STEP_UP_REQUIRED'), {
        code: 'ADMIN_STEP_UP_REQUIRED',
        status: 403,
        response: { data: { code: 'ADMIN_STEP_UP_REQUIRED' } },
      }),
    );
    render(<InsightsDashboard />);

    await waitFor(() => {
      expect(screen.getByTestId('dimension-error').textContent).toContain(
        '管理验证已过期，请重新验证后再试',
      );
    });
    // 总览不受下钻失败影响
    expect(screen.getByTestId('metric-readouts')).toBeTruthy();
  });

  it('刷新后从 URL 恢复筛选；多选筛选写回 canonical / 原子 URL', async () => {
    goto('/admin/insights?range=90d&compare=0&postId=post1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(overviewMock).toHaveBeenCalledWith(
      { range: '90d', filters: { postId: 'post1' }, compare: false },
      expect.anything(),
    );
    // 刷新恢复：控件回读 URL
    expect((screen.getByLabelText('文章', { selector: 'select' }) as HTMLSelectElement).value).toBe('post1');
    expect(screen.getByTestId('active-filters').textContent).toContain('文章');
    // 地址栏保持 canonical（不丢 compare=0 / postId / 显式下钻维度）
    expect(window.location.search).toBe('?range=90d&compare=0&postId=post1&dimension=post');
  });

  it('连续选择多个筛选后，URL 是同一份完整查询（不残留旧参数）', async () => {
    goto('/admin/insights?compare=1');
    render(<InsightsDashboard />);

    await screen.findByTestId('metric-readouts');
    const postSelect = (await screen.findByLabelText('文章', { selector: 'select' })) as HTMLSelectElement;
    await waitFor(() => expect(postSelect.options.length).toBeGreaterThan(1));

    fireEvent.change(postSelect, { target: { value: 'post1' } });
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('postId')).toBe('post1');
    });

    fireEvent.change(screen.getByLabelText('来源'), {
      target: { value: 'https://example.com' },
    });

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get('postId')).toBe('post1');
      expect(params.get('referrerOrigin')).toBe('https://example.com');
      // admin canonical：compare 必须显式留在 URL 里
      expect(params.get('compare')).toBe('1');
      // 默认 range 不写进 URL
      expect(params.get('range')).toBeNull();
    });
  });

  it('后退/前进从 URL 恢复筛选，而不是保留本地状态', async () => {
    goto('/admin/insights?compare=1');
    render(<InsightsDashboard />);

    await screen.findByTestId('metric-readouts');
    const postSelect = (await screen.findByLabelText('文章', { selector: 'select' })) as HTMLSelectElement;
    await waitFor(() => expect(postSelect.options.length).toBeGreaterThan(1));

    fireEvent.change(postSelect, { target: { value: 'post1' } });
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('postId')).toBe('post1');
    });

    // 模拟浏览器后退：地址栏回到没有 postId 的历史条目并派发 popstate
    act(() => {
      window.history.replaceState(null, '', '/admin/insights?compare=1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await waitFor(() => {
      expect((screen.getByLabelText('文章', { selector: 'select' }) as HTMLSelectElement).value).toBe('');
    });
    expect(window.location.search).toBe('?compare=1');
    await waitFor(() => {
      expect(overviewMock).toHaveBeenLastCalledWith(
        { range: '30d', filters: {}, compare: true },
        expect.anything(),
      );
    });
  });

  it('总览失败时给出可重试的模块位，重试成功后恢复指标', async () => {
    goto('/admin/insights?range=7d&compare=1');
    overviewMock.mockRejectedValueOnce(
      Object.assign(new Error('boom'), { code: 'QUERY_FAILED', status: 500 }),
    );
    render(<InsightsDashboard />);

    expect(await screen.findByText('浏览数据暂不可用，可重试')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试浏览数据' }));

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.queryByText('浏览数据暂不可用，可重试')).toBeNull();
  });

  it('局部指标不可用时单独标注，不把整页说成没有数据', async () => {
    goto('/admin/insights?range=7d&compare=1');
    overviewMock.mockResolvedValue(
      overview({ range: '7d', interactionsAvailable: false }),
    );
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.getByText(/互动指标不可用/)).toBeTruthy();
    // 浏览量仍然真实渲染
    expect(screen.getByTestId('metric-value-pageViews')).toBeTruthy();
  });

  it('关闭环比（compare=0）时趋势卡说「环比已关闭」，不误报「暂无可比历史」', async () => {
    goto('/admin/insights?range=30d&compare=0');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(overviewMock).toHaveBeenCalledWith(
      { range: '30d', filters: {}, compare: false },
      expect.anything(),
    );
    // TrendPanel 必须收到 compareEnabled=false：主动关闭与「没有历史」是两件事
    expect(await screen.findByTestId('trend-compare-disabled')).toBeTruthy();
    expect(screen.queryByText('暂无可比历史')).toBeNull();
  });

  it('管理员切换环比开关：canonical 写 compare=0，趋势卡同步关闭', async () => {
    goto('/admin/insights?range=7d&compare=1');
    render(<InsightsDashboard />);
    await screen.findByTestId('metric-readouts');

    fireEvent.click(screen.getByRole('switch', { name: /环比上一周期/ }));

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('compare')).toBe('0');
    });
    expect(await screen.findByTestId('trend-compare-disabled')).toBeTruthy();
    expect(overviewMock).toHaveBeenLastCalledWith(
      { range: '7d', filters: {}, compare: false },
      expect.anything(),
    );
  });

  it('手机抽屉「应用」读取尚未回车的路径文本并写回 URL', async () => {
    breakpoint.isMobile = true;
    breakpoint.isDesktop = false;
    goto('/admin/insights?compare=1');
    render(<InsightsDashboard />);

    await screen.findByTestId('metric-readouts');
    fireEvent.click(screen.getByTestId('filters-trigger'));
    await screen.findByTestId('filters-drawer');

    fireEvent.change(screen.getByLabelText('页面路径'), { target: { value: '/about' } });
    fireEvent.click(screen.getByRole('button', { name: '应用' }));

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get('path')).toBe('/about');
      expect(params.get('dimension')).toBe('path');
      expect(params.get('compare')).toBe('1');
    });
  });
});

describe('InsightsDashboard · 作者（author）只读总览', () => {
  it('不渲染管理筛选/下钻/导出，也不请求 drilldown 或携带管理筛选', async () => {
    authState.role = 'author';
    goto('/admin/insights?range=7d&compare=1&country=CN&device=mobile&dimension=region&page=2');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();

    // 请求里只有公开 overview 允许的对象筛选（这里为空），compare 仍为 true
    expect(overviewMock).toHaveBeenCalledWith(
      { range: '7d', filters: {}, compare: true },
      expect.anything(),
    );
    // 下钻是 step-up 管理能力：作者连请求都不能发
    expect(drilldownMock).not.toHaveBeenCalled();

    // 管理数据不渲染
    expect(screen.queryByLabelText('国家/地区')).toBeNull();
    expect(screen.queryByLabelText('地区')).toBeNull();
    expect(screen.queryByLabelText('设备')).toBeNull();
    expect(screen.queryByTestId('drilldown-placeholder')).toBeNull();
    expect(screen.queryByTestId('export-panel')).toBeNull();
    expect(screen.queryByTestId('export-button')).toBeNull();
    expect(screen.queryByText('设备分布')).toBeNull();
    // 明确说明作者权限范围，避免误以为页面缺失功能
    expect(screen.getByTestId('author-scope-note')).toBeTruthy();

    // 链接里被忽略的管理参数只解释参数名，不回显值
    const issues = screen.getByTestId('url-issues');
    for (const name of ['country', 'device', 'dimension', 'page']) {
      expect(issues.textContent).toContain(name);
    }

    // public canonical：开启的环比不写参数（hook 约定），管理参数被剔除
    expect(window.location.search).toBe('?range=7d');
  });

  it('作者点击排行里的文章仍可筛选（对象筛选是公开 overview 允许的）', async () => {
    authState.role = 'author';
    goto('/admin/insights?range=30d');
    render(<InsightsDashboard />);

    await screen.findByTestId('metric-readouts');
    fireEvent.click(screen.getByRole('button', { name: /文章一/ }));

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('postId')).toBe('post1');
    });
  });

  it('作者没有环比开关；compare=0 来自链接时照常请求，也不伪造 compare issue', async () => {
    authState.role = 'author';
    goto('/admin/insights?range=7d&compare=0');
    render(<InsightsDashboard />);

    await screen.findByTestId('metric-readouts');
    expect(overviewMock).toHaveBeenCalledWith(
      { range: '7d', filters: {}, compare: false },
      expect.anything(),
    );
    // public 范围没有可操作的环比控件（setCompare 会被 hook 拒绝）
    expect(screen.queryByRole('switch')).toBeNull();
    // compare=0 是合法的 public canonical，不是「被忽略的管理参数」
    expect(screen.queryByTestId('url-issues')).toBeNull();
    expect(window.location.search).toBe('?range=7d&compare=0');
  });
});

describe('InsightsDashboard · 复用观测站原语', () => {
  it('指标与趋势复用 MetricReadouts / TrendPanel（含等价数据表）', async () => {
    goto('/admin/insights?range=30d&compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.getByTestId('metric-value-pageViews')).toBeTruthy();
    expect(screen.getByTestId('metric-coverage')).toBeTruthy();
    expect(screen.getByRole('table', { name: /访问趋势数据/ })).toBeTruthy();
  });
});

describe('InsightsDashboard · 导出门（管理员 CSV 导出）', () => {
  it('super_admin 也渲染导出面板，且不会在渲染时自动导出', async () => {
    authState.role = 'super_admin';
    goto('/admin/insights?range=7d&compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('export-panel')).toBeTruthy();
    expect(screen.getByTestId('export-button')).toBeTruthy();
    expect(exportMock).not.toHaveBeenCalled();
  });

  it('reader 不渲染导出面板（导出只对 admin / super_admin 开放）', async () => {
    authState.role = 'reader';
    goto('/admin/insights?range=7d&compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.queryByTestId('export-panel')).toBeNull();
    expect(screen.queryByTestId('export-button')).toBeNull();
    expect(exportMock).not.toHaveBeenCalled();
  });

  it('概览仍是旧范围时，导出面板不把旧窗口日期配给新查询', async () => {
    // 模拟切换 range 的 loading 旧数据：URL 已是 7d，但 overview 仍返回 30d。
    overviewMock.mockImplementation(() => Promise.resolve(overview({ range: '30d' })));
    goto('/admin/insights?range=7d&compare=1');
    render(<InsightsDashboard />);

    expect(await screen.findByTestId('export-panel')).toBeTruthy();
    const exportWindow = await screen.findByTestId('export-window');
    // 概览窗口（2026-11-25 ~ 2026-11-27）属于旧范围，不能当成 7d 的导出窗口。
    expect(exportWindow.getAttribute('data-window-source')).toBe('server-csv');
    expect(exportWindow.textContent).toContain('按当前筛选导出');
    expect(exportWindow.textContent).toContain('服务端 CSV');
    expect(exportWindow.textContent).not.toContain('2026-11-25');
    expect(exportMock).not.toHaveBeenCalled();
  });
});
