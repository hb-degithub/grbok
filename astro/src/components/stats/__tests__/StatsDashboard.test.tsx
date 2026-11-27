import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import type { AnalyticsOverview, AnalyticsRange } from '../../../lib/analytics/types';

/**
 * 公开观测站 `/stats`（设计 §3.1 / §4 / 计划 Task 8）。
 *
 * 这里锁定的是「页面如何说真话」，不是样式细节：
 * 1. 数据来自真实 `useAnalytics({ scope: 'public' })`（本节 mock 的是 service，
 *    hook 的 URL 解析、范围切换与重试路径都真实执行）；
 * 2. 7 / 30 / 90 与 1 年 / 全部历史都写进请求（URL 唯一事实来源）；
 * 3. 更新时间、窗口与覆盖率来自服务端；拿不到就明说，不伪造；
 * 4. 首次失败保留四个模块位，刷新失败保留上一次成功数据；
 * 5. 局部能力失败（浏览 / 互动 / 地理）分别标注，不混成整页空数据；
 * 6. 公开地理只有热度等级，小样本国家不披露个数；
 * 7. 加载骨架只占真实模块的位置，不画假地图。
 *
 * 地图组件本身由 `DualModeGeoMap.test.tsx` / `GeoObservatory.test.tsx` 覆盖，
 * 这里替换成桩以隔离 canvas，但传入的数据仍按真实契约断言。
 */

const { overviewMock, mapProps } = vi.hoisted(() => ({
  overviewMock: vi.fn(),
  mapProps: { latest: null as Record<string, unknown> | null },
}));

vi.mock('../../../lib/services/analyticsService', () => ({
  analyticsService: {
    overview: overviewMock,
    drilldown: vi.fn(),
    export: vi.fn(),
  },
}));

vi.mock('../DualModeGeoMap', () => ({
  default: (props: Record<string, unknown>) => {
    mapProps.latest = props;
    return React.createElement('div', { 'data-testid': 'geo-map-mock' });
  },
}));

// 必须在 vi.mock 之后导入：让被测组件拿到被替换的 service / 地图桩。
import StatsDashboard from '../StatsDashboard';

/** 不触发图表懒加载：等价数据表仍可断言，且不会把 ECharts 拉进 jsdom。 */
class NoopIntersectionObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => [] as IntersectionObserverEntry[]);
}

const DAY_MS = 86_400_000;
const END_DAY = '2026-11-27';
const GENERATED_AT = '2026-11-27T05:30:00.000Z';

function daySeries(days: number) {
  const end = Date.parse(`${END_DAY}T00:00:00Z`);
  return Array.from({ length: days }, (_, index) => {
    const bucket = new Date(end - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    return {
      bucket,
      pageViews: 10 + index,
      visitorDays: 5 + (index % 3),
      // 今天尚未日结，其余都是终值。
      complete: bucket !== END_DAY,
    };
  });
}

/**
 * 上一周期逐日序列：服务端 `previousSeries` 与当前窗口的「完整日」等长，
 * 末位紧邻当前完整段首日（30d 当前完整日 29 天 → 上一周期 T-58..T-30）。
 * 这里刻意不裁剪：前端必须自己按当前完整日等长裁剪后再交给 TrendPanel。
 */
function previousDaySeries(days: number, extra = 0) {
  const end = Date.parse(`${END_DAY}T00:00:00Z`);
  const count = days - 1 + extra;
  return Array.from({ length: count }, (_, index) => {
    const offset = days + (count - 1 - index);
    return {
      bucket: new Date(end - offset * DAY_MS).toISOString().slice(0, 10),
      pageViews: 4 + index,
      visitorDays: 2 + (index % 2),
      complete: true,
    };
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function monthSeries() {
  return [
    { bucket: '2026-10', pageViews: 400, visitorDays: 200, complete: true },
    { bucket: '2026-11', pageViews: 620, visitorDays: 310, complete: false },
  ];
}

function overviewFor(
  range: AnalyticsRange,
  overrides: Partial<AnalyticsOverview> = {},
): AnalyticsOverview {
  const monthly = range === '1y' || range === 'all';
  const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const series = monthly ? monthSeries() : daySeries(monthly ? 30 : days);
  const previousSeries = monthly ? [] : previousDaySeries(days);
  const windowStartDay = series[0]!.bucket;
  return {
    meta: {
      range,
      fromDay: windowStartDay,
      toDay: END_DAY,
      from: `${windowStartDay}T00:00:00.000Z`,
      toExclusive: `${END_DAY}T00:00:00.000Z`,
      compare: true,
      previous: previousSeries.length
        ? { fromDay: previousSeries[0]!.bucket, toDay: previousSeries[previousSeries.length - 1]!.bucket }
        : null,
      timezone: 'Asia/Shanghai',
      generatedAt: GENERATED_AT,
      filters: {},
      dimension: null,
      scope: 'public',
    },
    coverage: {
      mode: 'mixed-daily',
      timezone: 'Asia/Shanghai',
      sourceMinDay: '2026-01-01',
      rawFromDay: '2026-11-01',
      rawStartDay: '2026-11-01',
      lastFinalizedDay: '2026-11-26',
      windowStartDay,
      windowEndDay: END_DAY,
      metricEndDay: END_DAY,
      coveredDays: series.length,
      missingDays: [],
      partial: false,
      detail: 'available',
    },
    metrics: {
      pageViews: 1234,
      visitorDays: 321,
      averageDaily: 41.1,
      completeDayAverage: 41.2,
      coveredDayAverage: 41.1,
      todayPartial: 3,
      interactions: 12,
    },
    compare: { available: true, baseline: 39.9, delta: 1.3, reason: null },
    series,
    previousSeries,
    countries: [
      { key: 'CN', level: 'high' },
      { key: 'US', level: 'medium' },
      { key: 'JP', level: 'low' },
    ],
    smallCountryCount: 2,
    geo: { status: 'ready' },
    availability: { views: true, interactions: true, geo: true },
    topPosts: [
      { key: 'post-1', title: '把观测站做成一面镜子', slug: 'observatory-mirror', views: 120, visitorDays: 60 },
    ],
    topReferrers: [{ key: 'https://example.com', views: 30 }],
    topDevices: null,
    ...overrides,
  };
}

function lastRequest(): Record<string, unknown> {
  return (overviewMock.mock.calls.at(-1)?.[0] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', NoopIntersectionObserver);
  overviewMock.mockReset();
  overviewMock.mockImplementation(async (query: { range?: AnalyticsRange }) =>
    overviewFor(query?.range ?? '30d'),
  );
  mapProps.latest = null;
  window.history.replaceState(null, '', '/stats');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/stats');
});

describe('StatsDashboard · 公开观测站', () => {
  it('用真实公开分析接口渲染指标 / 趋势 / 全球足迹 / 热门内容与来源', async () => {
    render(<StatsDashboard />);

    expect(await screen.findByTestId('metric-readouts')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '浏览趋势' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '热门内容' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '访问来源' })).toBeTruthy();

    // 指标卡用服务端 null/0 语义，不再出现旧的「总访问量 / 独立访客（30天）」。
    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('1,234');
    for (const stale of ['总访问量', '独立访客（30天）', '今日访问', '统计天数']) {
      expect(screen.queryByText(stale)).toBeNull();
    }

    // 首次请求就是公开范围，绝不带管理筛选或维度；环比默认开启。
    expect(lastRequest().range).toBe('30d');
    expect(lastRequest().filters).toEqual({});
    expect(lastRequest().dimension).toBeUndefined();
    expect(lastRequest().compare).toBe(true);
  });

  it('更新时间与观测窗口来自服务端，并给出诚实的隐私口径', async () => {
    render(<StatsDashboard />);

    const freshness = await screen.findByTestId('observatory-freshness');
    const time = freshness.querySelector('time');
    expect(time?.getAttribute('datetime')).toBe(GENERATED_AT);
    expect(freshness.textContent).toContain('更新于');

    expect(screen.getByTestId('observatory-window').textContent).toContain('2026-10-29');
    expect(screen.getByTestId('observatory-window').textContent).toContain(END_DAY);

    // 覆盖率与环比都来自 coverage / compare，不是本地推算。
    const coverage = screen.getByTestId('metric-coverage');
    expect(coverage.textContent).toContain('已覆盖 30 天');
    expect(screen.getByTestId('metric-compare').textContent).toContain('较上一完整周期');

    const privacy = screen.getByTestId('observatory-privacy').textContent ?? '';
    expect(privacy).toContain('按日匿名标识');
    expect(privacy).toContain('聚合统计');
    for (const overclaim of ['完全匿名', '无法追踪', '不记录任何', '绝对隐私', '任何人都看不到']) {
      expect(document.body.textContent ?? '').not.toContain(overclaim);
    }
  });

  it('7 / 30 / 90 天切换写入真实请求并高亮当前范围', async () => {
    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    expect(screen.getByRole('button', { name: '近 30 天' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));
    await waitFor(() => expect(lastRequest().range).toBe('7d'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '近 7 天' }).getAttribute('aria-pressed')).toBe('true'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('observatory-window').textContent).toContain('2026-11-21'),
    );

    fireEvent.click(screen.getByRole('button', { name: '近 90 天' }));
    await waitFor(() => expect(lastRequest().range).toBe('90d'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '近 90 天' }).getAttribute('aria-pressed')).toBe('true'),
    );
  });

  it('1 年 / 全部历史只提供按月汇总与趋势，不出现下钻入口', async () => {
    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    fireEvent.click(screen.getByRole('button', { name: '全部历史' }));
    await waitFor(() => expect(lastRequest().range).toBe('all'));
    await waitFor(() => expect(screen.getByTestId('observatory').getAttribute('data-range')).toBe('all'));

    expect(screen.getByText(/按月汇总/)).toBeTruthy();
    expect(screen.getByText('月份', { selector: 'th' })).toBeTruthy();
    // 公开页永远没有「查看明细 / 下钻」按钮，也没有任何后台入口。
    expect(screen.queryByRole('button', { name: /明细|下钻/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /明细|下钻/ })).toBeNull();
    expect(document.querySelector('a[href*="/admin"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '近 1 年' }));
    await waitFor(() => expect(lastRequest().range).toBe('1y'));
  });

  it('首次加载失败时保留四个模块位，并可原地重试恢复', async () => {
    overviewMock.mockReset();
    overviewMock.mockRejectedValueOnce({ code: 'QUERY_FAILED', status: 500, message: 'boom', detail: '' });
    overviewMock.mockImplementation(async (query: { range?: AnalyticsRange }) =>
      overviewFor(query?.range ?? '30d'),
    );

    render(<StatsDashboard />);

    // 更新时间和窗口不可用时明说，不用占位数字冒充。
    expect(await screen.findByTestId('observatory-freshness')).toBeTruthy();
    expect(screen.getByTestId('observatory-freshness').textContent).toContain('更新时间不可用');
    expect(screen.getByTestId('observatory-window').textContent).toContain('不可用');

    // 模块位保留：指标、趋势、全球足迹、热门内容、访问来源。
    expect(screen.getByText('查询失败，请稍后重试')).toBeTruthy();
    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByText('地理数据加载失败')).toBeTruthy();
    expect(screen.getByText('数据暂不可用，可重试')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '热门内容' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '访问来源' })).toBeTruthy();
    expect(screen.queryByTestId('metric-readouts')).toBeNull();
    expect(screen.queryByTestId('geo-map-mock')).toBeNull();
    // 失败时绝不显示 0 充当「没有访问」。
    expect(screen.queryByTestId('metric-value-pageViews')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试浏览数据' }));

    expect(await screen.findByTestId('metric-readouts', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('1,234');
  });

  it('刷新失败保留上一次成功数据，并标明可能不是最新', async () => {
    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    overviewMock.mockRejectedValueOnce({ code: 'NETWORK', status: 0, message: 'offline', detail: '' });
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));

    const stale = await screen.findByTestId('observatory-stale');
    expect(stale.textContent).toContain('网络连接失败');
    expect(stale.textContent).toContain('上一次');

    // 数据模块仍在，指标准确反映「保留的是旧数据」而不是清空。
    expect(screen.getByTestId('metric-readouts')).toBeTruthy();
    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('1,234');
  });

  it('浏览 / 互动 / 地理局部不可用时分别标注，不伪装成整页空数据', async () => {
    overviewMock.mockReset();
    overviewMock.mockResolvedValue(
      overviewFor('30d', {
        availability: { views: false, interactions: false, geo: false },
        metrics: {
          pageViews: null,
          visitorDays: null,
          averageDaily: null,
          completeDayAverage: null,
          coveredDayAverage: null,
          todayPartial: null,
          interactions: null,
        },
        compare: { available: false, baseline: null, delta: null, reason: null },
        geo: { status: 'unavailable' },
        countries: [],
        smallCountryCount: 0,
      }),
    );

    render(<StatsDashboard />);

    await screen.findByTestId('metric-readouts');
    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('—');
    expect(screen.getByTestId('views-unavailable').textContent).toContain('浏览数据暂不可用');
    expect(screen.getByTestId('interactions-unavailable').textContent).toContain('互动数据暂不可用');
    // 不可用 ≠ 空数据：覆盖率仍然渲染，地理给「未配置」而不是「没有访问」。
    expect(screen.getByTestId('metric-coverage')).toBeTruthy();
    expect(screen.getByText('地理数据未配置')).toBeTruthy();
    expect(screen.getByTestId('metric-compare').textContent).toContain('暂无可比历史');
  });

  it('加载时骨架只占真实模块的位置，不画假地图也不显示假数字', async () => {
    overviewMock.mockReset();
    overviewMock.mockReturnValue(new Promise(() => {}));

    render(<StatsDashboard />);

    const root = screen.getByTestId('observatory');
    expect(root.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('readouts-skeleton')).toBeTruthy();
    expect(screen.getByTestId('trend-skeleton')).toBeTruthy();
    expect(screen.getByTestId('geo-skeleton')).toBeTruthy();
    expect(screen.getByText('正在加载地理数据…')).toBeTruthy();
    expect(screen.queryByTestId('geo-map-mock')).toBeNull();
    expect(screen.queryByTestId('metric-readouts')).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('链接里不适用于公开统计的参数会被忽略并说明', async () => {
    window.history.replaceState(null, '', '/stats?range=999d&country=CN&page=2');

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    const issues = screen.getByTestId('url-issues').textContent ?? '';
    expect(issues).toContain('range');
    expect(issues).toContain('country');
    expect(issues).toContain('page');
    // 被丢弃的值绝不能混进请求。
    expect(lastRequest().range).toBe('30d');
    expect(lastRequest().filters).toEqual({});
  });

  it('公开地图只传热度等级，小样本国家不披露个数', async () => {
    overviewMock.mockReset();
    overviewMock.mockResolvedValue(overviewFor('30d', { smallCountryCount: 7 }));

    render(<StatsDashboard />);
    await screen.findByTestId('geo-map-mock');

    const small = screen.getByTestId('geo-small-note').textContent ?? '';
    expect(small).toContain('不公开任何计数');
    expect(small).not.toMatch(/[0-9]/);

    const worldData = (mapProps.latest?.worldData ?? {}) as Record<string, Record<string, unknown>>;
    expect(Object.keys(worldData).length).toBeGreaterThan(0);
    for (const datum of Object.values(worldData)) {
      expect(Object.keys(datum).sort()).toEqual(['country', 'level', 'name', 'weight']);
    }
    // 排行同样只有档位，不含精确访问量。
    const ranking = screen.getByTestId('geo-ranking').textContent ?? '';
    expect(ranking).not.toContain('次浏览');
    expect(ranking).not.toContain('访客·日');
  });

  it('地理骨架的绝对定位遮罩锚在自身卡片内，不会盖住 h1 与指标', () => {
    overviewMock.mockReset();
    overviewMock.mockReturnValue(new Promise(() => {}));

    render(<StatsDashboard />);

    const skeleton = screen.getByTestId('geo-skeleton');
    const status = screen.getByText('正在加载地理数据…');
    const box = status.parentElement as HTMLElement;
    // 遮罩是 absolute inset-0：最近定位祖先必须是卡片内部的这个盒子，
    // 否则它会按页面根节点铺满，盖住 h1 / 指标 / 范围按钮。
    expect(box.className).toContain('relative');
    const overlay = box.querySelector('.absolute');
    expect(overlay).not.toBeNull();
    expect(skeleton.contains(overlay)).toBe(true);
    expect(overlay!.closest('.relative')).toBe(box);
  });

  it('30d → 7d 响应未返回时沿用旧标签并显式标注更新中，回来后整体换成 7d', async () => {
    const pending = deferred<AnalyticsOverview>();
    let call = 0;
    overviewMock.mockReset();
    overviewMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return Promise.resolve(overviewFor('30d'));
      return pending.promise;
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');
    expect(screen.getByText('近 30 天浏览量')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));
    await waitFor(() => expect(lastRequest().range).toBe('7d'));

    // hook 保留旧数据的阶段：标签、窗口、趋势表都必须仍是旧数据的口径，
    // 绝不能出现「近 7 天浏览量 + 30 天数字」。
    expect(screen.getByText('近 30 天浏览量')).toBeTruthy();
    expect(screen.queryByText('近 7 天浏览量')).toBeNull();
    expect(screen.getByTestId('observatory-window').textContent).toContain('2026-10-29');
    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('1,234');

    // 明确「更新中」，而不是让用户以为旧数字已经是新范围。
    const updating = screen.getByTestId('observatory-updating');
    expect(updating.textContent).toContain('更新中');
    expect(updating.textContent).toContain('近 7 天');
    expect(updating.textContent).toContain('近 30 天');
    expect(screen.getByTestId('observatory').getAttribute('aria-busy')).toBe('true');

    // TrendPanel 的 loading 不得清空已有数据表（旧数据仍在，只是刷新中）。
    const trendTable = screen.getByRole('region', { name: /访问趋势数据表/ });
    expect(within(trendTable).getByText('2026-10-29')).toBeTruthy();

    await act(async () => {
      pending.resolve(overviewFor('7d'));
      await pending.promise;
    });

    await waitFor(() => expect(screen.getByText('近 7 天浏览量')).toBeTruthy());
    expect(screen.queryByTestId('observatory-updating')).toBeNull();
    expect(screen.getByTestId('observatory-window').textContent).toContain('2026-11-21');
    expect(screen.getByTestId('observatory').getAttribute('aria-busy')).toBe('false');
  });

  it('新范围请求失败时保留旧窗口数据与旧标签，不改用新范围文案', async () => {
    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    overviewMock.mockRejectedValueOnce({ code: 'NETWORK', status: 0, message: 'offline', detail: '' });
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));

    const stale = await screen.findByTestId('observatory-stale');
    expect(stale.textContent).toContain('网络连接失败');

    // 失败后仍是上一份 30d 数据：文案必须与 meta/coverage 一致，不能漂成 7d。
    expect(screen.getByText('近 30 天浏览量')).toBeTruthy();
    expect(screen.queryByText('近 7 天浏览量')).toBeNull();
    expect(screen.getByTestId('observatory-window').textContent).toContain('2026-10-29');
    expect(screen.queryByTestId('observatory-updating')).toBeNull();
    expect(screen.getByTestId('observatory').getAttribute('aria-busy')).toBe('false');
  });

  it('compare=0 时整页口径一致：指标卡与趋势卡都说「环比已关闭」，不出现「暂无可比历史」', async () => {
    window.history.replaceState(null, '', '/stats?compare=0');
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      meta: { ...base.meta, compare: false },
      compare: { available: false, baseline: null, delta: null, reason: null },
      previousSeries: [],
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    // 关闭状态必须真的进请求（不发 compare）。
    expect(lastRequest().compare).toBe(false);

    // 指标卡与趋势卡必须同一个口径。
    expect(screen.getByTestId('metric-compare').textContent).toBe('环比已关闭');
    expect(screen.getByTestId('trend-compare-disabled').textContent).toContain('环比已关闭');

    // 主动关闭 ≠ 没有历史：整页任何位置都不许出现「暂无可比历史」。
    expect(document.body.textContent ?? '').not.toContain('暂无可比历史');
    expect(screen.queryByTestId('compare-note')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: /上一周期浏览量/ })).toBeNull();
  });

  it('URL 把 compare 改成 0 时，屏上旧 payload 仍按自己的 meta.compare 标注', async () => {
    const pending = deferred<AnalyticsOverview>();
    let call = 0;
    overviewMock.mockReset();
    overviewMock.mockImplementation(() => {
      call += 1;
      if (call === 1) return Promise.resolve(overviewFor('30d'));
      return pending.promise;
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');
    expect(screen.getByTestId('metric-compare').textContent).toContain('较上一完整周期');

    await act(async () => {
      window.history.pushState(null, '', '/stats?compare=0');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(lastRequest().compare).toBe(false));

    // hook 仍显示 compare=1 的旧 payload：标签跟数据走，不能提前说「已关闭」。
    expect(screen.getByTestId('metric-compare').textContent).toContain('较上一完整周期');
    expect(screen.getByRole('columnheader', { name: /上一周期浏览量/ })).toBeTruthy();

    const off = overviewFor('30d');
    await act(async () => {
      pending.resolve({
        ...off,
        meta: { ...off.meta, compare: false },
        compare: { available: false, baseline: null, delta: null, reason: null },
        previousSeries: [],
      });
      await pending.promise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('metric-compare').textContent).toBe('环比已关闭'),
    );
    expect(screen.getByTestId('trend-compare-disabled').textContent).toContain('环比已关闭');
    expect(screen.queryByRole('columnheader', { name: /上一周期浏览量/ })).toBeNull();
  });

  it('coverage.detail=POLICY_LIMITED 时给出能力说明，不当作空数据或失败重试', async () => {
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      coverage: { ...base.coverage, detail: 'POLICY_LIMITED' },
      availability: { views: false, interactions: false, geo: true },
      series: [],
      previousSeries: [],
      metrics: {
        pageViews: null,
        visitorDays: null,
        averageDaily: null,
        completeDayAverage: null,
        coveredDayAverage: null,
        todayPartial: null,
        interactions: null,
      },
      compare: { available: false, baseline: null, delta: null, reason: null },
      topPosts: [],
      topReferrers: [],
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    const capability = screen.getByTestId('views-capability').textContent ?? '';
    expect(capability).toContain('只提供汇总与单维度排行');
    expect(capability).toContain('不是空数据');
    // 能力限制不是失败：不出现「可重试」的失败文案。
    expect(capability).not.toContain('可重试');
    expect(screen.queryByText('浏览数据暂不可用，可重试')).toBeNull();
    // 互动指标同样按能力说明，而不是「失败可重试」。
    expect(screen.getByTestId('interactions-capability').textContent).toContain('只提供汇总与单维度排行');
    expect(screen.queryByText('互动数据暂不可用，可重试')).toBeNull();

    // 排行空态同样解释能力边界，而不是普通「暂无内容数据」。
    for (const name of ['热门内容', '访问来源']) {
      const region = screen.getByRole('region', { name });
      expect(within(region).getByText(/只提供汇总与单维度排行/)).toBeTruthy();
      expect(within(region).queryByText('当前范围暂无内容数据')).toBeNull();
    }
  });

  it('coverage.detail=CROSS_FILTER_REQUIRES_RAW 时说明保留期限制，不给重试入口', async () => {
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      coverage: { ...base.coverage, detail: 'CROSS_FILTER_REQUIRES_RAW' },
      availability: { views: false, interactions: false, geo: true },
      topPosts: [],
      topReferrers: [],
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    const capability = screen.getByTestId('views-capability').textContent ?? '';
    expect(capability).toContain('早于原始事件保留期');
    // 互动同为「筛选早于保留期、无法给出组合」，不能提示可重试。
    expect(screen.getByTestId('interactions-capability').textContent).toContain('早于原始事件保留期');
    expect(screen.queryByText(/浏览数据暂不可用/)).toBeNull();
    expect(screen.queryByText(/互动数据暂不可用，可重试/)).toBeNull();
    expect(screen.queryByRole('button', { name: /重试浏览数据|重试刷新/ })).toBeNull();
  });

  it('存在 previousSeries 时按当前完整日等长裁剪并画出对比列', async () => {
    const base = overviewFor('30d');
    // 服务端给 30 天：前端必须裁到当前完整日的 29 天，否则 TrendPanel 会拒绝。
    base.previousSeries = previousDaySeries(30, 1);

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    expect(screen.getByRole('columnheader', { name: /上一周期浏览量/ })).toBeTruthy();
    expect(screen.queryByTestId('compare-note')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(/接口不返回|永不返回/);
  });

  it('没有 previousSeries 时只说明「本次没有序列」，不断言接口永不返回', async () => {
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({ ...base, previousSeries: [] });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    const note = screen.getByTestId('compare-note').textContent ?? '';
    expect(note).toContain('本次');
    expect(note).toContain('上一周期');
    expect(note).not.toMatch(/接口不返回|永不返回/);
    // TrendPanel 自己说明没有可用的上一周期数据，而不是画一条假虚线。
    expect(screen.getByText('暂无可比历史')).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: /上一周期浏览量/ })).toBeNull();
  });

  it('previousSeries 存在但当前没有完整日时，说「当前序列没有完整日」，不是响应无序列', async () => {
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      // 只有今天这一条尚未日结的记录：当前完整日数 = 0。
      series: [{ bucket: END_DAY, pageViews: 1, visitorDays: 1, complete: false }],
      previousSeries: previousDaySeries(30),
      coverage: { ...base.coverage, windowStartDay: END_DAY, coveredDays: 1 },
      meta: { ...base.meta, fromDay: END_DAY },
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    // 序列在响应里，只是没有完整日：页面不能说成「本次响应没有序列」。
    expect(screen.getByText(/当前序列没有完整日可比较/)).toBeTruthy();
    expect(document.body.textContent ?? '').not.toContain('本次响应没有可用的上一周期逐日序列');
    expect(screen.queryByTestId('compare-note')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: /上一周期浏览量/ })).toBeNull();
  });

  it('90d 服务端判定不可比时只说「暂无可比历史」，不补充「响应缺序列」', async () => {
    const base = overviewFor('90d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      // 真实 90d 早退形状：请求了 compare，但范围不可比 → 没有 baseline，也没有序列。
      compare: {
        available: false,
        baseline: null,
        delta: null,
        reason: 'RANGE_90D_NOT_COMPARABLE',
      },
      previousSeries: [],
      meta: { ...base.meta, compare: true, previous: null },
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    expect(screen.getByTestId('metric-compare').textContent).toBe('暂无可比历史');
    // 范围不可比 ≠ 响应缺序列：页面不能再补一条「本次响应没有序列」的说明
    // （那条说明还会引用并不存在的环比数字）。
    expect(screen.queryByTestId('compare-note')).toBeNull();
    expect(document.body.textContent ?? '').not.toContain('本次响应没有可用的上一周期逐日序列');
    expect(screen.queryByRole('columnheader', { name: /上一周期浏览量/ })).toBeNull();
  });

  it('能力限制下 views=true 也说明能力边界，地理按不可用展示而不是普通空数据', async () => {
    const base = overviewFor('30d');
    overviewMock.mockReset();
    overviewMock.mockResolvedValue({
      ...base,
      coverage: { ...base.coverage, detail: 'POLICY_LIMITED' },
      // 服务端早退 payload 的真实形状：views 仍为 true，geo=false、countries=[]。
      availability: { views: true, interactions: true, geo: false },
      geo: { status: 'empty' },
      countries: [],
      smallCountryCount: 0,
      topPosts: [],
      topReferrers: [],
      compare: { available: false, baseline: null, delta: null, reason: 'RANGE_NOT_COMPARABLE' },
      previousSeries: [],
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');

    // views 可用不是「一切正常」：排行/地理被能力限制，必须解释而不是留白。
    expect(screen.queryByTestId('views-unavailable')).toBeNull();
    const capability = screen.getByTestId('views-capability').textContent ?? '';
    expect(capability).toContain('只提供汇总与单维度排行');
    expect(capability).toContain('不是空数据');
    expect(capability).not.toContain('可重试');

    // 地理按「能力限制 / 不可用」展示：不是「当前范围无地理数据」，也不是未配置。
    const geo = screen.getByRole('region', { name: '全球足迹' });
    expect(geo.getAttribute('data-status')).toBe('unavailable');
    expect(geo.getAttribute('data-testid')).toBe('geo-capability');
    expect(geo.textContent).toContain('地理分布未在此范围提供');
    expect(geo.textContent).not.toContain('当前范围无地理数据');
    expect(within(geo).queryByRole('button', { name: /重试/ })).toBeNull();
    expect(document.body.textContent ?? '').not.toContain('地理数据未配置');

    for (const name of ['热门内容', '访问来源']) {
      const region = screen.getByRole('region', { name });
      expect(within(region).getByText(/只提供汇总与单维度排行/)).toBeTruthy();
      expect(within(region).queryByText('当前范围暂无内容数据')).toBeNull();
    }
  });

  it('同范围重新取数失败再重试时，错误与对比说明都只出现一次', async () => {
    let failNext = false;
    overviewMock.mockReset();
    overviewMock.mockImplementation(async (query: { range?: AnalyticsRange }) => {
      if (failNext) {
        failNext = false;
        throw { code: 'NETWORK', status: 0, message: 'offline', detail: '' };
      }
      const base = overviewFor(query?.range ?? '30d');
      return { ...base, previousSeries: [] };
    });

    render(<StatsDashboard />);
    await screen.findByTestId('metric-readouts');
    expect(screen.getAllByTestId('compare-note')).toHaveLength(1);

    // 切到 7d 失败：保留旧数据，错误文案只出现一次（没有第二份重试说明）。
    failNext = true;
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }));
    const stale = await screen.findByTestId('observatory-stale');
    expect(stale.textContent).toContain('网络连接失败');
    expect(screen.getAllByText(/网络连接失败/)).toHaveLength(1);

    // 同范围重试成功后，对比说明仍只有一份，没有重复堆叠。
    fireEvent.click(within(stale).getByRole('button', { name: '重试刷新' }));
    await waitFor(() => expect(screen.queryByTestId('observatory-stale')).toBeNull());
    await waitFor(() => expect(screen.getByText('近 7 天浏览量')).toBeTruthy());
    expect(screen.getAllByTestId('compare-note')).toHaveLength(1);
    expect(screen.getAllByText('暂无可比历史')).toHaveLength(1);
  });
});
