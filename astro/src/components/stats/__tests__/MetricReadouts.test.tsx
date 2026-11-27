import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';

import MetricReadouts from '../MetricReadouts';
import RankedBreakdown from '../RankedBreakdown';
import type { AnalyticsCompare, AnalyticsCoverage, AnalyticsMetrics } from '../../../lib/analytics/types';

/**
 * 观测站指标卡与排行契约（设计 §4.1 / §7）。
 *
 * - 标签必须能独立说明口径：近 N 天浏览量 / 访客·日 / 日均浏览（含今天）/ 当前有效互动；
 * - null 是不可用，显示「—」，绝不用 0 冒充；
 * - 0 是真实值，必须显示 0；
 * - 不可比时统一「暂无可比历史」；
 * - 累计内容互动分必须与窗口内互动分开说明，不能混为同一个数字。
 */

const coverage: AnalyticsCoverage = {
  mode: 'mixed-daily',
  timezone: 'Asia/Shanghai',
  sourceMinDay: '2026-01-01',
  rawFromDay: '2026-08-29',
  rawStartDay: '2026-08-29',
  lastFinalizedDay: '2026-11-26',
  windowStartDay: '2026-10-29',
  windowEndDay: '2026-11-27',
  metricEndDay: '2026-11-27',
  coveredDays: 29,
  missingDays: ['2026-11-10'],
  partial: true,
  detail: 'available',
};

const metrics: AnalyticsMetrics = {
  pageViews: 1234,
  visitorDays: 321,
  averageDaily: 12.5,
  completeDayAverage: 13,
  coveredDayAverage: 12,
  todayPartial: 7,
  interactions: null,
};

const unavailableCompare: AnalyticsCompare = {
  available: false,
  baseline: null,
  delta: null,
  reason: 'RAW_HISTORY_UNAVAILABLE',
};

const availableCompare: AnalyticsCompare = {
  available: true,
  baseline: 10,
  delta: 2.5,
  reason: null,
};

describe('MetricReadouts', () => {
  afterEach(() => cleanup());

  it('labels each readout with its true definition', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} range="30d" />);

    expect(screen.getByText('近 30 天浏览量')).toBeTruthy();
    expect(screen.getByText('访客·日')).toBeTruthy();
    expect(screen.getByText('日均浏览（含今天）')).toBeTruthy();
    expect(screen.getByText('当前有效互动')).toBeTruthy();

    const captions = screen.getByTestId('metric-readouts').textContent ?? '';
    expect(captions).toContain('包含已识别的 bot');
    expect(captions).toContain('非跨天独立访客');
    expect(captions).toContain('含今天');
  });

  it('keeps null availability as an em dash while zero stays zero', () => {
    render(
      <MetricReadouts
        metrics={{ ...metrics, interactions: 0, averageDaily: null }}
        compare={unavailableCompare}
        coverage={coverage}
        range="30d"
      />,
    );

    expect(screen.getByTestId('metric-value-pageViews').textContent).toBe('1,234');
    expect(screen.getByTestId('metric-value-visitorDays').textContent).toBe('321');
    expect(screen.getByTestId('metric-value-averageDaily').textContent).toBe('—');
    expect(screen.getByTestId('metric-value-interactions').textContent).toBe('0');
  });

  it('shows an em dash for unavailable interactions instead of zero', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />);
    expect(screen.getByTestId('metric-value-interactions').textContent).toBe('—');
  });

  it('disables comparison without fabricating a delta', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />);
    expect(screen.getByTestId('metric-compare').textContent).toBe('暂无可比历史');
  });

  it('renders 环比已关闭 when the caller passed compareEnabled=false', () => {
    render(
      <MetricReadouts
        metrics={metrics}
        compare={unavailableCompare}
        coverage={coverage}
        compareEnabled={false}
      />,
    );
    const text = screen.getByTestId('metric-compare').textContent ?? '';
    expect(text).toBe('环比已关闭');
    expect(text).not.toBe('暂无可比历史');
  });

  it('keeps the legacy unavailable copy when compareEnabled is omitted (default true)', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />);
    expect(screen.getByTestId('metric-compare').textContent).toBe('暂无可比历史');
  });

  it('renders a truthful comparison only when available', () => {
    render(<MetricReadouts metrics={metrics} compare={availableCompare} coverage={coverage} />);
    const text = screen.getByTestId('metric-compare').textContent ?? '';
    expect(text).toContain('+2.5');
    expect(text).toContain('基线 10.0');
  });

  it('reports real coverage and keeps cumulative score explained separately', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />);
    expect(screen.getByTestId('metric-coverage').textContent).toContain('已覆盖 29 天');
    expect(screen.getByTestId('metric-coverage').textContent).toContain('缺少 1 天日结数据');
    expect(screen.getByTestId('metric-note').textContent).toContain('内容互动分（累计）');
    expect(screen.getByTestId('metric-note').textContent).toContain('不随时间筛选变化');
  });

  it('derives the window length from coverage when no range prop is given', () => {
    render(<MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />);
    expect(screen.getByText('近 30 天浏览量')).toBeTruthy();
  });

  it('uses a unique heading id per instance instead of a fixed id', () => {
    const { container } = render(
      <>
        <MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />
        <MetricReadouts metrics={metrics} compare={unavailableCompare} coverage={coverage} />
      </>,
    );
    const ids = Array.from(container.querySelectorAll('[id]')).map((node) => node.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('metric-readouts-heading');
  });
});

describe('RankedBreakdown', () => {
  afterEach(() => cleanup());

  it('renders numeric rankings and marks unavailable values with an em dash', () => {
    render(
      <RankedBreakdown
        title="热门内容"
        items={[
          { key: 'p1', label: '文章一', value: 12, secondary: 4 },
          { key: 'p2', label: '文章二', value: null, secondary: null },
        ]}
      />,
    );

    const region = screen.getByRole('region', { name: '热门内容' });
    expect(within(region).getByText('文章一')).toBeTruthy();
    expect(within(region).getByText('12')).toBeTruthy();
    expect(within(region).getByText('—')).toBeTruthy();
  });

  it('never exposes a precise value when only a heat level is available', () => {
    render(
      <RankedBreakdown
        title="国家 / 地区"
        items={[{ key: 'CN', label: '中国', level: 'high', value: null }]}
        caption="仅展示热度等级，不含精确访问量。"
      />,
    );

    expect(screen.getByText('热度：高')).toBeTruthy();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('makes selectable rows buttons and reports the key', () => {
    const onSelect = vi.fn();
    render(
      <RankedBreakdown
        title="访问来源"
        items={[{ key: 'https://example.com', label: 'https://example.com', value: 8 }]}
        onSelect={onSelect}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /https:\/\/example\.com/ }));
    expect(onSelect).toHaveBeenCalledWith('https://example.com');
  });

  it('keeps an explicit empty state', () => {
    render(<RankedBreakdown title="访问来源" items={[]} emptyText="当前范围暂无来源数据" />);
    expect(screen.getByText('当前范围暂无来源数据')).toBeTruthy();
  });

  it('describes mixed level and numeric rows from the actual data', () => {
    render(
      <RankedBreakdown
        title="国家 / 地区"
        items={[
          { key: 'CN', label: '中国', level: 'high' },
          { key: 'US', label: '美国', value: 9 },
        ]}
      />,
    );
    // 混合数据不能笼统说“只有热度等级”，也不能漏掉缺失值说明。
    expect(screen.getByText(/带热度等级的条目只展示档位/)).toBeTruthy();
    expect(screen.getByText(/缺失值显示/)).toBeTruthy();
    expect(screen.getByText('热度：高')).toBeTruthy();
    expect(screen.getByText('9')).toBeTruthy();
  });

  it('keeps the ordinal readable for screen readers without fake roles', () => {
    const { container } = render(
      <RankedBreakdown
        title="热门内容"
        items={[
          { key: 'p1', label: '文章一', value: 12 },
          { key: 'p2', label: '文章二', value: 8 },
        ]}
      />,
    );
    expect(screen.getByText('第 1 名，')).toBeTruthy();
    expect(screen.getByText('第 2 名，')).toBeTruthy();
    expect(screen.getAllByText('次浏览').length).toBeGreaterThanOrEqual(2);
    // 无 role 的 span 不挂 aria-label：读屏不会读它，只会污染可访问性树。
    expect(container.querySelectorAll('span[aria-label]')).toHaveLength(0);
  });

  it('exposes a readable status while loading', () => {
    render(<RankedBreakdown title="访问来源" items={[]} loading />);
    expect(screen.getByRole('status').textContent).toContain('正在加载排行数据');
    expect(screen.queryByText('当前范围暂无数据')).toBeNull();
  });
});
