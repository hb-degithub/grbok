import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import React from 'react';

// Mock ECharts
vi.mock('../../lib/echarts-map', () => ({
  echarts: {
    init: vi.fn(() => ({
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
    })),
    registerMap: vi.fn(),
  },
  registerWorldMap: vi.fn().mockResolvedValue(undefined),
  registerChinaMap: vi.fn().mockResolvedValue(undefined),
}));

// Mock Globe3D 组件（避免 Three.js 在测试环境中加载），并截获传入等级数据
const { globeProps } = vi.hoisted(() => ({ globeProps: { latest: null as any } }));
vi.mock('./Globe3D', () => ({
  default: (props: any) => {
    globeProps.latest = props;
    return React.createElement('div', { 'data-testid': 'globe-3d' }, '3D Globe');
  },
}));

// Mock ResizeObserver
const resizeCallbacks: ResizeObserverCallback[] = [];
class MockResizeObserver {
  constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
global.ResizeObserver = MockResizeObserver as any;

import DualModeGeoMap from './DualModeGeoMap';
import { echarts } from '../../lib/echarts-map';

/** 公开地理只有热度等级；weight 是等级映射权重（1/2/3），不是浏览量。 */
const mockWorldData = {
  '156': { level: 'high' as const, weight: 3, name: 'China' },
  '840': { level: 'low' as const, weight: 1, name: 'United States' },
};

/** 取最近一次传给 ECharts 的配置。 */
function lastOption() {
  return vi.mocked(echarts.init).mock.results.at(-1)!.value.setOption.mock.calls.at(-1)[0];
}

describe('DualModeGeoMap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resizeCallbacks.length = 0;
  });

  it('does not resize the 2D chart after its container loses its layout during a mode switch', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '2D' }));
    await waitFor(() => expect(echarts.init).toHaveBeenCalled());
    const instance = vi.mocked(echarts.init).mock.results.at(-1)!.value;
    const map = screen.getByRole('img', { name: '国际访客地理分布地图' });
    Object.defineProperty(map, 'clientWidth', { value: 0, configurable: true });
    Object.defineProperty(map, 'clientHeight', { value: 0, configurable: true });
    resizeCallbacks.at(-1)!([], {} as ResizeObserver);
    expect(instance.resize).not.toHaveBeenCalled();
  });

  it('默认 2D 模式（避免默认加载 three），可切换 3D', async () => {
    render(
      <DualModeGeoMap worldData={mockWorldData} />
    );

    // 默认 3D 模式，应显示 3D 加载状态或 3D 组件
    await waitFor(() => {
      expect(screen.getByRole('tablist')).toBeTruthy();
    });

    // 仅保留 3D/2D 两种世界地图视图
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].textContent).toBe('3D');
    expect(tabs[1].textContent).toBe('2D');

    // 默认应为 2D 激活（3D 需要额外加载 three，不作为首屏默认）
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    // 仍可切到 3D
    fireEvent.click(tabs[0]);
    await waitFor(() => {
      expect(screen.getAllByRole('tab')[0].getAttribute('aria-selected')).toBe('true');
      expect(screen.getAllByRole('tab')[1].getAttribute('aria-selected')).toBe('false');
    });
  });

  it('只提供 2D/3D 切换，不再提供中国省份视图', async () => {
    render(
      <DualModeGeoMap worldData={mockWorldData} />
    );

    await waitFor(() => {
      const tabs = screen.getAllByRole('tab');
      expect(tabs).toHaveLength(2);
      expect(tabs[0].textContent).toBe('3D');
      expect(tabs[1].textContent).toBe('2D');
    });
  });

  it('切换到 2D 模式后加载 ECharts 地图', async () => {
    render(
      <DualModeGeoMap worldData={mockWorldData} />
    );

    await waitFor(() => {
      expect(screen.getByRole('tablist')).toBeTruthy();
    });

    // 先切到 3D，再切回 2D（默认已是 2D，重复点击不会重新加载）
    fireEvent.click(screen.getAllByRole('tab')[0]);
    fireEvent.click(screen.getAllByRole('tab')[1]);

    // 2D 模式下应显示加载状态
    await waitFor(() => {
      expect(screen.getByRole('status')).toBeTruthy();
    });

    // 加载完成后应显示 ECharts 容器
    await waitFor(() => {
      expect(echarts.init).toHaveBeenCalled();
    });
  });

  it('2D 模式地图加载失败时显示错误信息和重试按钮', async () => {
    const { registerWorldMap } = await import('../../lib/echarts-map');
    (registerWorldMap as any).mockRejectedValueOnce(new Error('Network error'));

    render(
      <DualModeGeoMap worldData={mockWorldData} />
    );

    // 默认即 2D，地图注册失败会直接进入错误态（错误态替换掉切换器）
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByText('重新加载')).toBeTruthy();
    });
  });

  it('2D 仅加载世界地图，仍保留中国的国家级访问数据', async () => {
    const { registerWorldMap, registerChinaMap } = await import('../../lib/echarts-map');
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '2D' }));
    await waitFor(() => expect(echarts.init).toHaveBeenCalled());
    expect(registerWorldMap).toHaveBeenCalled();
    expect(registerChinaMap).not.toHaveBeenCalled();
    expect(screen.queryByRole('tab', { name: '中国' })).toBeNull();
    const option = lastOption();
    expect(option.geo.map).toBe('world');
    // value 是热度等级权重（1/2/3），不是浏览量；不存在 uv / views 字段。
    expect(option.series[0].data).toContainEqual({ name: 'China', value: 3, level: 'high', regionId: '156' });
    expect(option.series[0].data).toContainEqual({ name: 'United States', value: 1, level: 'low', regionId: '840' });
    for (const datum of option.series[0].data) {
      expect(datum).not.toHaveProperty('views');
      expect(datum).not.toHaveProperty('uv');
      expect(Number.isFinite(datum.value)).toBe(true);
    }
  });

  it('色阶固定为低/中/高 1-3 三档，不随数据连续伸缩', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '2D' }));
    await waitFor(() => expect(echarts.init).toHaveBeenCalled());

    const option = lastOption();
    expect(option.visualMap.type).toBe('piecewise');
    expect(option.visualMap.calculable).toBe(false);
    expect(option.visualMap.pieces.map((piece: any) => [piece.value, piece.label])).toEqual([
      [1, '低'],
      [2, '中'],
      [3, '高'],
    ]);
    // 未设 min/max 连续区间：等级是离散档位，避免出现"热度 2.3"之类的伪造刻度。
    expect(option.visualMap.min).toBeUndefined();
    expect(option.visualMap.max).toBeUndefined();
  });

  it('tooltip 只显示「热度：低/中/高」，不出现浏览量、独立访客或 NaN', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '2D' }));
    await waitFor(() => expect(echarts.init).toHaveBeenCalled());
    const formatter = lastOption().tooltip.formatter as (params: any) => string;

    const high = formatter({ name: 'China', value: 3, data: { level: 'high', weight: 3 } });
    expect(high).toContain('热度：高');
    expect(high).not.toMatch(/浏览量|独立访客|NaN|undefined|次/);

    const low = formatter({ name: 'United States', value: 1, data: { level: 'low', weight: 1 } });
    expect(low).toContain('热度：低');

    // 无等级数据（例如地图上未命中的国家）显示"暂无数据"，而不是 0 或 NaN。
    const empty = formatter({ name: 'Nowhere', value: undefined, data: {} });
    expect(empty).toContain('暂无数据');
    expect(empty).not.toMatch(/NaN|undefined/);
  });

  it('切到 3D 时同样只传等级权重，不传浏览量', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());

    expect(globeProps.latest.worldData).toEqual(mockWorldData);
    for (const datum of Object.values(globeProps.latest.worldData as Record<string, any>)) {
      expect(datum).not.toHaveProperty('views');
      expect(datum).not.toHaveProperty('uv');
      expect(Number.isFinite(datum.weight)).toBe(true);
    }
  });
});
