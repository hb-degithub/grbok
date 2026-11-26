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
      { country: 'IR', level: 'medium' }, // 有中文名、无 numeric：仍进排行与计数
      { country: 'CW', level: 'low' }, // 无中文名：用国家代码展示
    ],
  },
};

/** 按后端返回顺序断言排行榜里的国家先后。 */
function rankingText(): string {
  return screen.getByTestId('geo-ranking').textContent ?? '';
}

function expectRankingOrder(names: string[]) {
  const text = rankingText();
  const positions = names.map((name) => text.indexOf(name));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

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
    // CN / US / JP / IR / CW（HK 并入 CN；IR、CW 无地图区域但仍计数）
    expect(screen.getByText(countMatcher('5'))).toBeTruthy();

    expect(document.body.textContent).not.toMatch(/NaN|undefined/);

    // 地图只含能映射 numeric 的国家，且只有视觉等级，不含任何精确数字字段。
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
    expect(worldData['364']).toBeUndefined(); // 伊朗无 numeric，不虚构地图区域

    // 无中文名的国家代码仍可展示；有中文名的无 numeric 国家进入排行。
    expect(rankingText()).toContain('伊朗');
    expect(rankingText()).toContain('CW');
    expect(screen.getByText(/地图仅展示可识别区域/)).toBeTruthy();
    expectRankingOrder(['中国', '伊朗', '美国', 'CW', '日本']);
  });

  it('CN low + HK high 合并为中国并取最高档', async () => {
    statsState.data = {
      ...PUBLIC_DTO,
      geo: {
        countries: [
          { country: 'HK', level: 'high' },
          { country: 'CN', level: 'low' },
        ],
      },
    };

    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    expect(screen.getByText(countMatcher('1'))).toBeTruthy();
    // 只保留一个中国条目，且档位取 HK 的 high。
    expect(screen.getAllByText('中国')).toHaveLength(1);
    expect(rankingText()).toContain('热度：高');
    expect(rankingText()).not.toContain('热度：低');
    expect(mapProps.latest.worldData['156']).toEqual({ level: 'high', weight: 3, name: '中国' });
  });

  it('无 numeric 但有中文名的国家进入排行与计数，地图只画可识别区域', async () => {
    statsState.data = {
      ...PUBLIC_DTO,
      geo: {
        countries: [
          { country: 'IR', level: 'high' },
          { country: 'CN', level: 'low' },
        ],
      },
    };

    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    expect(screen.getByText(countMatcher('2'))).toBeTruthy();
    // 地图只绘制 CN，伊朗仅在排行中出现。
    const worldData = mapProps.latest.worldData as Record<string, any>;
    expect(Object.keys(worldData)).toEqual(['156']);
    expect(JSON.stringify(worldData)).not.toContain('伊朗');
    expect(rankingText()).toContain('伊朗');
    expect(rankingText()).toContain('热度：高');
    expect(screen.getByText(/地图仅展示可识别区域/)).toBeTruthy();
  });

  it('同一档位按国家代码升序，不依赖后端返回顺序也不泄露数量', async () => {
    statsState.data = {
      ...PUBLIC_DTO,
      geo: {
        countries: [
          { country: 'US', level: 'medium' },
          { country: 'JP', level: 'medium' },
          { country: 'IR', level: 'medium' },
        ],
      },
    };

    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    // IR < JP < US（按国家代码升序），与后端数组顺序无关。
    expectRankingOrder(['伊朗', '日本', '美国']);
    expect(rankingText()).not.toContain('次浏览');
    expect(rankingText()).not.toContain('位独立访客');
    expect(rankingText()).not.toContain('浏览量');
  });

  it('排行榜只显示「热度：低/中/高」，不显示浏览量或独立访客', async () => {
    render(<StatsDashboard variant="public" />);

    await screen.findByTestId('geo-map');
    expect(screen.getAllByText(/^热度：(低|中|高)$/).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText(/仅展示热度等级/)).toBeTruthy();
    expect(screen.queryByText(/仅展示公开热度等级/)).toBeNull();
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
