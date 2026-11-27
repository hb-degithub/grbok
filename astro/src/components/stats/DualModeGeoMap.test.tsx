import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import React from 'react';

const env = vi.hoisted(() => {
  type Handler = (params: any) => void;
  interface FakeInstance {
    setOption: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    dispatchAction: ReturnType<typeof vi.fn>;
    handlers: Map<string, Handler>;
  }

  const instances: FakeInstance[] = [];
  const make = (): FakeInstance => {
    const handlers = new Map<string, Handler>();
    const instance: FakeInstance = {
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
      on: vi.fn((event: string, handler: Handler) => {
        handlers.set(event, handler);
      }),
      off: vi.fn((event: string) => {
        handlers.delete(event);
      }),
      dispatchAction: vi.fn(),
      handlers,
    };
    instances.push(instance);
    return instance;
  };

  const globeProps = { latest: null as any };
  return { instances, make, globeProps };
});

// Mock ECharts：canvas 在 jsdom 不可用，这里记录组件如何建图、缩放与复位。
vi.mock('../../lib/echarts-map', () => ({
  echarts: {
    init: vi.fn(() => env.make()),
    registerMap: vi.fn(),
  },
  registerWorldMap: vi.fn(() => Promise.resolve()),
  registerChinaMap: vi.fn(() => Promise.resolve()),
}));

// Mock Globe3D 组件（避免 Three.js 在测试环境中加载），并截获传入等级数据
vi.mock('./Globe3D', () => ({
  default: (props: any) => {
    env.globeProps.latest = props;
    return React.createElement(
      'div',
      { 'data-testid': 'globe-3d' },
      React.createElement(
        'button',
        { type: 'button', onClick: () => props.onFallback?.() },
        '模拟 3D 渲染失败',
      ),
    );
  },
}));

// Mock ResizeObserver
const resizeCallbacks: ResizeObserverCallback[] = [];
class MockResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
global.ResizeObserver = MockResizeObserver as any;

import DualModeGeoMap from './DualModeGeoMap';
import { echarts, registerWorldMap } from '../../lib/echarts-map';

/** 公开地理只有热度等级；weight 是等级映射权重（1/2/3），不是浏览量。 */
const mockWorldData = {
  '156': { level: 'high' as const, weight: 3, name: 'China' },
  '840': { level: 'low' as const, weight: 1, name: 'United States' },
};

/** 与 GeoObservatory 一致的中文名 + 国家代码（地图点击需要反查国家代码）。 */
const linkedWorldData = {
  '156': { level: 'high' as const, weight: 3, name: '中国', country: 'CN' },
  '840': { level: 'medium' as const, weight: 2, name: '美国', country: 'US' },
};

function lastInstance() {
  return env.instances.at(-1)!;
}

/** 取最近一次传给 ECharts 的配置。 */
function latestSetOptionCall(): any[] {
  return lastInstance().setOption.mock.calls.at(-1)!;
}

function lastOption() {
  return latestSetOptionCall()[0];
}

async function waitForMap() {
  await waitFor(() => expect(env.instances.length).toBeGreaterThan(0));
  await waitFor(() => expect(lastInstance().setOption).toHaveBeenCalled());
  return lastOption();
}

function fireMapEvent(name: string) {
  lastInstance().handlers.get('click')?.({ name });
}

describe('DualModeGeoMap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.instances.length = 0;
    resizeCallbacks.length = 0;
  });

  it('does not resize the 2D chart after its container loses its layout during a mode switch', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(await screen.findByRole('tab', { name: '2D' }));
    await waitFor(() => expect(echarts.init).toHaveBeenCalled());
    const instance = lastInstance();
    const map = screen.getByRole('img', { name: '国际访客地理分布地图' });
    Object.defineProperty(map, 'clientWidth', { value: 0, configurable: true });
    Object.defineProperty(map, 'clientHeight', { value: 0, configurable: true });
    resizeCallbacks.at(-1)!([], {} as ResizeObserver);
    expect(instance.resize).not.toHaveBeenCalled();
  });

  it('默认 2D 模式（避免默认加载 three），可切换 3D', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);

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

  it('2D/3D 是关联的 tab/tabpanel，方向键可切换（含循环）', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    await waitForMap();

    const tab3d = screen.getByRole('tab', { name: '3D' });
    const tab2d = screen.getByRole('tab', { name: '2D' });
    expect(tab2d.getAttribute('aria-controls')).not.toBe(tab3d.getAttribute('aria-controls'));
    const panel2d = document.getElementById(tab2d.getAttribute('aria-controls')!);
    expect(panel2d?.getAttribute('role')).toBe('tabpanel');
    expect(panel2d?.getAttribute('aria-labelledby')).toBe(tab2d.id);

    fireEvent.keyDown(tab2d, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: '3D' }).getAttribute('aria-selected')).toBe('true'));

    fireEvent.keyDown(screen.getByRole('tab', { name: '3D' }), { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
  });

  it('只提供 2D/3D 切换，不再提供中国省份视图', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);

    await waitFor(() => {
      const tabs = screen.getAllByRole('tab');
      expect(tabs).toHaveLength(2);
      expect(tabs[0].textContent).toBe('3D');
      expect(tabs[1].textContent).toBe('2D');
    });
  });

  it('2D 与 3D 往返不重复拉取世界地图，也不再整页刷新', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    await waitForMap();
    expect(vi.mocked(registerWorldMap)).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: '2D' }));
    await waitForMap();

    expect(vi.mocked(registerWorldMap)).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('重新加载')).toBeNull();
  });

  it('2D 地图加载失败时保留切换器，重试只重建地图而不刷新页面', async () => {
    vi.mocked(registerWorldMap).mockRejectedValueOnce(new Error('Network error'));

    render(<DualModeGeoMap worldData={mockWorldData} />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByText('地图数据加载失败，请重试')).toBeTruthy();
    });
    // 错误态不再吞掉 2D/3D 切换器
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.queryByText('重新加载')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试地图' }));
    await waitForMap();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('2D 仅加载世界地图，仍保留中国的国家级访问数据', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    const option = await waitForMap();

    expect(vi.mocked(registerWorldMap)).toHaveBeenCalled();
    expect(screen.queryByRole('tab', { name: '中国' })).toBeNull();
    expect(option.geo.map).toBe('world');
    // value 是热度等级权重（1/2/3），不是浏览量；不存在 uv / views 字段。
    expect(option.series[0].data).toContainEqual(
      expect.objectContaining({ name: 'China', value: 3, level: 'high', regionId: '156' }),
    );
    expect(option.series[0].data).toContainEqual(
      expect.objectContaining({ name: 'United States', value: 1, level: 'low', regionId: '840' }),
    );
    for (const datum of option.series[0].data) {
      expect(datum).not.toHaveProperty('views');
      expect(datum).not.toHaveProperty('uv');
      expect(Number.isFinite(datum.value)).toBe(true);
    }
  });

  it('色阶固定为低/中/高 1-3 三档，不随数据连续伸缩', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    const option = await waitForMap();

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
    const formatter = (await waitForMap()).tooltip.formatter as (params: any) => string;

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

  it('selectedCountry 会写进 geo.regions[].selected，其他区域保持未选中', async () => {
    render(
      <DualModeGeoMap worldData={linkedWorldData} selectedCountry="CN" onSelect={vi.fn()} />,
    );
    const option = await waitForMap();

    expect(option.geo.regions.find((region: any) => region.name === '中国').selected).toBe(true);
    expect(option.geo.regions.find((region: any) => region.name === '美国').selected).toBe(false);
    // series 数据仍只有等级权重，选中状态不引入任何数值。
    expect(option.series[0].data.find((datum: any) => datum.regionId === '156')).toEqual(
      expect.objectContaining({ value: 3, level: 'high', country: 'CN' }),
    );
  });

  it('点击地图区域会回传国家代码（受控模式由父组件决定选中）', async () => {
    const onSelect = vi.fn();
    render(
      <DualModeGeoMap worldData={linkedWorldData} selectedCountry={null} onSelect={onSelect} />,
    );
    await waitForMap();

    fireMapEvent('中国');
    expect(onSelect).toHaveBeenCalledWith('CN');
  });

  it('非受控模式下点击地图区域会自己高亮，且不会选中没有数据的区域', async () => {
    const onSelect = vi.fn();
    render(<DualModeGeoMap worldData={linkedWorldData} onSelect={onSelect} />);
    await waitForMap();

    fireMapEvent('美国');
    await waitFor(() =>
      expect(lastOption().geo.regions.find((region: any) => region.name === '美国').selected).toBe(true),
    );
    expect(onSelect).toHaveBeenCalledWith('US');

    fireMapEvent('蒙古');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('缩放按钮派发 geoRoam，复位用 notMerge 重建默认视野', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    const initial = await waitForMap();
    expect(initial.geo.zoom).toBe(1.2);

    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    const zoomCall = lastInstance().dispatchAction.mock.calls.at(-1)![0];
    expect(zoomCall.type).toBe('geoRoam');
    expect(zoomCall.zoom).toBeGreaterThan(1);

    fireEvent.click(screen.getByRole('button', { name: '缩小' }));
    expect(lastInstance().dispatchAction.mock.calls.at(-1)![0].zoom).toBeLessThan(1);

    fireEvent.click(screen.getByRole('button', { name: '复位' }));
    const [option, opts] = latestSetOptionCall();
    expect(option.geo.zoom).toBe(1.2);
    expect(opts.notMerge).toBe(true);
  });

  it('3D 渲染失败时回退 2D，由 onFallback 承担，不再整页刷新', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    await waitForMap();

    fireEvent.click(screen.getByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '模拟 3D 渲染失败' }));

    await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByText('重新加载')).toBeNull();
  });

  it('prefers-reduced-motion 下关闭地图动画', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as any;

    try {
      render(<DualModeGeoMap worldData={mockWorldData} />);
      const option = await waitForMap();
      expect(option.animation).toBe(false);
      expect(option.animationDurationUpdate).toBe(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('切到 3D 时同样只传等级权重，不传浏览量', async () => {
    render(<DualModeGeoMap worldData={mockWorldData} />);
    fireEvent.click(screen.getByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());

    expect(env.globeProps.latest.worldData).toEqual(mockWorldData);
    for (const datum of Object.values(env.globeProps.latest.worldData as Record<string, any>)) {
      expect(datum).not.toHaveProperty('views');
      expect(datum).not.toHaveProperty('uv');
      expect(Number.isFinite(datum.weight)).toBe(true);
    }
  });
});

// cleanup 由 @testing-library/react 的自动清理负责；显式导入避免 lint 误报。
void cleanup;
