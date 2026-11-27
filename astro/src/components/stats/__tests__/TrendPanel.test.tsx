import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import TrendPanel from '../TrendPanel';

/**
 * 观测站趋势面板契约（设计 §4.3 / §9.1）。
 *
 * 这里不渲染真实 ECharts（canvas 在 jsdom 不可用），而是锁定组件如何调用
 * `echarts-core` 以及「表格等价物」是否诚实：
 * 1. 0 浏览日是真实数据，必须保留（7 天全 0 仍画 7 个点、表格 7 行）；
 * 2. 缺日结的日期不是 0，不能补出假零线，表格也不给 0；
 * 3. 当前/上一周期覆盖不足时不绘制对比线，显示「暂无可比历史」；
 * 4. 图表渲染失败或接口报错都必须保留数据表，重试只回调 onRetry，不刷新页面；
 * 5. 图表在进入视口后才初始化，卸载时 dispose，主题变化时重建 option。
 */

const coreMock = vi.hoisted(() => {
  type FakeChart = {
    setOption: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    dispatch: ReturnType<typeof vi.fn>;
  };

  const makeChart = (): FakeChart => ({
    setOption: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: vi.fn(() => () => {}),
    dispatch: vi.fn(),
  });

  const charts: FakeChart[] = [];
  const themeListeners: Array<() => void> = [];

  const tokens = {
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
  };

  const initChart = vi.fn(() => {
    const chart = makeChart();
    charts.push(chart);
    return chart;
  });

  const chartTokens = vi.fn(() => tokens);

  const watchTheme = vi.fn((listener: () => void) => {
    themeListeners.push(listener);
    return () => {
      const index = themeListeners.indexOf(listener);
      if (index >= 0) themeListeners.splice(index, 1);
    };
  });

  return {
    makeChart,
    charts,
    themeListeners,
    tokens,
    initChart,
    chartTokens,
    watchTheme,
    isReducedMotion: vi.fn(() => false),
    withAlpha: vi.fn((color: string, alpha: number) => `${color}@${alpha}`),
  };
});

vi.mock('../../../lib/echarts-core', () => coreMock);

// jsdom 没有 IntersectionObserver：这里提供可控实现，用于验证「进入视口才加载」。
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly callback: IntersectionObserverCallback;
  readonly observed: Element[] = [];
  observe = vi.fn((element: Element) => {
    this.observed.push(element);
  });
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }
}

class MockResizeObserver {
  readonly callback: ResizeObserverCallback;
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
}

function intersect(): void {
  const observer = MockIntersectionObserver.instances.at(-1);
  if (!observer) throw new Error('no IntersectionObserver instance');
  observer.callback(
    [{ isIntersecting: true, target: observer.observed[0] } as IntersectionObserverEntry],
    observer as unknown as IntersectionObserver,
  );
}

function lastChart() {
  const chart = coreMock.charts.at(-1);
  if (!chart) throw new Error('chart not initialized');
  return chart;
}

function lastOption(): any {
  const calls = lastChart().setOption.mock.calls;
  if (calls.length === 0) throw new Error('setOption not called');
  return calls.at(-1)![0];
}


const DAY = 24 * 60 * 60 * 1000;
function day(offset: number, start = '2026-11-20'): string {
  const base = Date.parse(`${start}T00:00:00Z`);
  return new Date(base + offset * DAY).toISOString().slice(0, 10);
}

function point(bucket: string, pageViews: number, visitorDays = pageViews, complete = true) {
  return { bucket, pageViews, visitorDays, complete };
}

describe('TrendPanel', () => {
  beforeEach(() => {
    MockIntersectionObserver.instances.length = 0;
    coreMock.charts.length = 0;
    coreMock.themeListeners.length = 0;
    coreMock.initChart.mockClear();
    coreMock.initChart.mockImplementation(() => {
      const chart = coreMock.makeChart();
      coreMock.charts.push(chart);
      return chart;
    });
    coreMock.chartTokens.mockClear();
    coreMock.watchTheme.mockClear();
    coreMock.isReducedMotion.mockClear();
    coreMock.isReducedMotion.mockReturnValue(false);
    global.IntersectionObserver = MockIntersectionObserver as any;
    global.ResizeObserver = MockResizeObserver as any;
  });

  afterEach(() => {
    cleanup();
  });

  it('renders an equivalent table that keeps seven zero-view days visible', async () => {
    const series = Array.from({ length: 7 }, (_, index) => point(day(index), 0, 0));
    render(<TrendPanel series={series} loading={false} onRetry={vi.fn()} />);

    const table = screen.getByRole('table', { name: '访问趋势数据' });
    expect(table).toBeTruthy();
    // 表头 + 7 个真实 0 浏览日；0 不是「无数据」。
    expect(table.querySelectorAll('tbody tr')).toHaveLength(7);
    expect(screen.getAllByText('0').length).toBeGreaterThanOrEqual(7);

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastOption().series[0].data).toEqual([0, 0, 0, 0, 0, 0, 0]));
  });

  it('does not turn a missing rollup day into a zero value', async () => {
    // 24 与 26 之间缺 25：缺口不能补 0，表格标记缺日结，折线必须断开。
    const series = [point(day(0), 0, 0), point(day(2), 4, 2)];
    render(<TrendPanel series={series} loading={false} onRetry={vi.fn()} />);

    const table = screen.getByRole('table', { name: '访问趋势数据' });
    expect(table.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(screen.getByText('2026-11-21')).toBeTruthy();
    expect(screen.getByText('缺日结数据')).toBeTruthy();

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastOption().series[0].data).toEqual([0, null, 4]));
  });

  it('marks an unfinalized day and disables comparison when either period is incomplete', async () => {
    const series = [point(day(0), 0, 0, true), point(day(1), 4, 2, false)];
    const compareSeries = [point('2026-11-18', 10, 5, true), point('2026-11-19', 8, 4, true)];
    render(
      <TrendPanel series={series} compareSeries={compareSeries} loading={false} onRetry={vi.fn()} />,
    );

    expect(screen.getByText('尚未日结')).toBeTruthy();
    expect(screen.getByText('暂无可比历史')).toBeTruthy();

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastOption().series).toHaveLength(2));
    const names = lastOption().series.map((entry: any) => entry.name);
    expect(names).not.toContain('上一周期');
  });

  it('plots a dashed comparison line only when both periods are fully finalized', async () => {
    const series = [point(day(0), 3, 2), point(day(1), 5, 3)];
    const compareSeries = [point('2026-11-18', 4, 2), point('2026-11-19', 6, 3)];
    render(
      <TrendPanel series={series} compareSeries={compareSeries} loading={false} onRetry={vi.fn()} />,
    );

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastOption().series).toHaveLength(3));
    const compareEntry = lastOption().series.find((entry: any) => entry.name === '上一周期');
    expect(compareEntry).toBeTruthy();
    expect(compareEntry.lineStyle.type).toBe('dashed');
    expect(compareEntry.data).toEqual([4, 6]);
    expect(screen.queryByText('暂无可比历史')).toBeNull();
  });

  it('keeps the table and retries in place when the request fails', async () => {
    const onRetry = vi.fn();
    render(
      <TrendPanel
        series={[point(day(0), 0, 0)]}
        loading={false}
        error={{ name: 'AnalyticsRequestError', message: 'boom', code: 'QUERY_FAILED', status: 500, detail: 'x' }}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole('table', { name: '访问趋势数据' })).toBeTruthy();
    expect(screen.getByText('查询失败，请稍后重试')).toBeTruthy();

    const reload = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(window.location, 'reload');
    try {
      Object.defineProperty(window.location, 'reload', { configurable: true, value: reload });
    } catch {
      /* jsdom 不允许改写时跳过 reload 断言，仍验证 onRetry 是唯一副作用 */
    }

    fireEvent.click(screen.getByRole('button', { name: '重试趋势数据' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('table', { name: '访问趋势数据' })).toBeTruthy();

    if (descriptor) Object.defineProperty(window.location, 'reload', descriptor);
  });

  it('keeps the table and allows a chart re-init when the renderer fails', async () => {
    coreMock.initChart.mockImplementationOnce(() => {
      throw new Error('canvas unavailable');
    });
    render(<TrendPanel series={[point(day(0), 0, 0)]} loading={false} onRetry={vi.fn()} />);

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(screen.getByText('图表渲染失败，数据表仍可使用')).toBeTruthy());
    expect(screen.getByRole('table', { name: '访问趋势数据' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试图表' }));
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('图表渲染失败，数据表仍可使用')).toBeNull());
  });

  it('waits for intersection before importing the chart core', async () => {
    render(<TrendPanel series={[point(day(0), 1, 1)]} loading={false} onRetry={vi.fn()} />);

    expect(coreMock.initChart).not.toHaveBeenCalled();
    expect(screen.getByRole('img', { name: /浏览趋势折线图/ }).closest('[data-chart-state]')).toHaveProperty(
      'dataset.chartState',
      'idle',
    );

    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
  });

  it('falls back to immediate init when IntersectionObserver is unavailable', async () => {
    // @ts-expect-error jsdom 环境允许删除缺失的观察器
    delete global.IntersectionObserver;
    render(<TrendPanel series={[point(day(0), 1, 1)]} loading={false} onRetry={vi.fn()} />);
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
  });

  it('disposes the chart on unmount', async () => {
    const { unmount } = render(<TrendPanel series={[point(day(0), 1, 1)]} loading={false} onRetry={vi.fn()} />);
    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    const chart = lastChart();
    unmount();
    expect(chart.dispose).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the option from fresh tokens when the theme changes', async () => {
    render(<TrendPanel series={[point(day(0), 1, 1)]} loading={false} onRetry={vi.fn()} />);
    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    const before = lastChart().setOption.mock.calls.length;

    await act(async () => {
      coreMock.themeListeners.forEach((listener) => listener());
    });

    await waitFor(() => expect(lastChart().setOption.mock.calls.length).toBeGreaterThan(before));
    expect(coreMock.chartTokens.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('disables animation when reduced motion is requested', async () => {
    coreMock.isReducedMotion.mockReturnValue(true);
    render(<TrendPanel series={[point(day(0), 1, 1)]} loading={false} onRetry={vi.fn()} />);
    await act(async () => {
      intersect();
    });
    await waitFor(() => expect(coreMock.initChart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastOption().animation).toBe(false));
  });

  it('renders an honest empty state instead of an empty chart', async () => {
    render(<TrendPanel series={[]} loading={false} onRetry={vi.fn()} />);
    expect(screen.getByText('当前范围暂无浏览数据')).toBeTruthy();
    expect(screen.queryByRole('table', { name: '访问趋势数据' })).toBeNull();
  });
});
