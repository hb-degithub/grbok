import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

/**
 * 公开统计看板 · 地理等级兼容（设计 §8）。
 *
 * 后端公开 geo 已变为 { countries: [{ country, level }] }，没有 views /
 * uniqueVisitors，也没有 regions / city。这里锁定：
 * 1. 只有等级也能渲染国家计数与排行榜，页面不出现 NaN / undefined；
 * 2. 排行榜与 tooltip 只显示「热度：低/中/高」，不显示任何国家精确数字；
 * 3. 即使服务端误发旧格式（views / uniqueVisitors / city），也不会被渲染。
 */

const { statsState, mapProps } = vi.hoisted(() => ({
  statsState: { data: null as any },
  mapProps: { latest: null as any },
}));

vi.mock('../../hooks/domains/useStats', () => ({
  useStats: () => ({ data: statsState.data, loading: false, error: null, refetch: vi.fn() }),
}));

// 地图本身由 DualModeGeoMap.test.tsx 覆盖；这里只截获传入的地图数据。
vi.mock('./DualModeGeoMap', () => ({
  default: (props: { worldData: Record<string, unknown> }) => {
    mapProps.latest = props;
    return React.createElement('div', { 'data-testid': 'geo-map' });
  },
}));

import StatsDashboard from './StatsDashboard';

// jsdom 没有 IntersectionObserver；CountUp 在挂载时创建观察者。
class MockIntersectionObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
}
global.IntersectionObserver = MockIntersectionObserver as any;

const PUBLIC_DTO = {
  range: '30d',
  totalViews: 1234,
  todayViews: 7,
  uniqueVisitors: 321,
  daily: [{ date: '2026-11-25', views: 40 }],
  topPages: [{ path: '/posts/hello', views: 40 }],
  topReferrers: [{ referrer: 'https://example.com', views: 12 }],
  geo: {
    countries: [
      { country: 'CN', level: 'high' },
      { country: 'US', level: 'medium' },
      { country: 'HK', level: 'high' }, // 合并进 CN，不单独计数
      { country: 'JP', level: 'low' },
      { country: 'ZZ', level: 'low' }, // 世界地图无对应区域，不编造
    ],
  },
};

/** 国家计数写在同一行内（<b>3</b> 个国家 / 地区），按整行文本匹配。 */
function countMatcher(count: string) {
  return (_content: string, element: Element | null) =>
    element?.tagName === 'SPAN'
    && element.textContent?.replace(/\s+/g, ' ').trim() === `${count} 个国家 / 地区`;
}

beforeEach(() => {
  statsState.data = PUBLIC_DTO;
  mapProps.latest = null;
});

afterEach(() => {
  cleanup();
  statsState.data = null;
});

describe('StatsDashboard · 公开地理等级', () => {
  it('只有等级也能渲染地图与国家计数，不出现 NaN / undefined', async () => {
    render(<StatsDashboard variant="public" />);

    const map = await screen.findByTestId('geo-map');
    expect(map).toBeTruthy();
    // CN / US / JP（HK 并入 CN，ZZ 无地图区域）
    expect(screen.getByText(countMatcher('3'))).toBeTruthy();

    expect(document.body.textContent).not.toMatch(/NaN|undefined/);

    // 地图数据只含视觉等级，不含任何精确数字字段。
    const worldData = mapProps.latest.worldData as Record<string, any>;
    expect(Object.keys(worldData).sort()).toEqual(['156', '392', '840']);
    for (const datum of Object.values(worldData)) {
      expect(Object.keys(datum).sort()).toEqual(['level', 'name', 'weight']);
      expect(Number.isFinite(datum.weight)).toBe(true);
      expect(datum.weight).toBeGreaterThanOrEqual(1);
      expect(datum.weight).toBeLessThanOrEqual(3);
    }
    expect(worldData['156']).toEqual({ level: 'high', weight: 3, name: '中国' });
    expect(worldData['840']).toEqual({ level: 'medium', weight: 2, name: '美国' });
    expect(worldData['392']).toEqual({ level: 'low', weight: 1, name: '日本' });
  });

  it('排行榜只显示「热度：低/中/高」，不显示浏览量或独立访客', async () => {
    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    expect(screen.getAllByText(/^热度：(低|中|高)$/).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText(/仅展示公开热度等级/)).toBeTruthy();
    expect(screen.queryByText(/位独立访客/)).toBeNull();
    expect(screen.queryByText(/次浏览/)).toBeNull();
  });

  it('旧格式误发精确数字与城市时也不会渲染，只保留可识别等级', async () => {
    statsState.data = {
      ...PUBLIC_DTO,
      geo: {
        countries: [
          { country: 'CN', level: 'medium', views: 9999, uniqueVisitors: 8888 },
          { country: 'US', views: 123, uniqueVisitors: 45 }, // 无 level → 丢弃
        ],
        regions: [{ country: 'CN', region: 'GD', city: '深圳', views: 500, uniqueVisitors: 400 }],
      },
    };

    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    expect(screen.getByText(countMatcher('1'))).toBeTruthy();
    expect(screen.getByText('热度：中')).toBeTruthy();
    expect(document.body.textContent).not.toContain('深圳');
    expect(document.body.textContent).not.toContain('9999');
    expect(document.body.textContent).not.toContain('8888');
    expect(document.body.textContent).not.toMatch(/NaN|undefined/);
    expect(screen.queryByText(/位独立访客/)).toBeNull();
  });

  it('没有地理数据时不渲染地图区块，其余指标照常显示', async () => {
    statsState.data = { ...PUBLIC_DTO, geo: { countries: [] } };

    render(<StatsDashboard variant="public" />);

    await waitFor(() => expect(screen.queryByTestId('geo-map')).toBeNull());
    expect(screen.getByText('近 30 天访问趋势')).toBeTruthy();
    expect(screen.getByText('热门页面 Top 10')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/NaN|undefined/);
  });
});
