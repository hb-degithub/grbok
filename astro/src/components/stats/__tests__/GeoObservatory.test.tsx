import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import React from 'react';

/**
 * 全球足迹观测站契约（设计 §4.2 / 计划 Task 7）。
 *
 * 这里不渲染真实 ECharts / Three.js：canvas 与 WebGL 在 jsdom 都不可用，
 * 测试锁定的是「组件如何调用渲染层」以及公开数据的诚实性：
 * 1. 默认 2D，3D 只在用户主动切换后按需加载（Three.js 不阻塞首屏）；
 * 2. 地图与排行共享同一个 selectedCountry：点击排行、点击地图都能双向联动，
 *    运行期选中通过 geoSelect / geoUnSelect 动作同步（ECharts 会缓存 selectedMap）；
 * 3. 公开数据只有 { key, level }，tooltip / 排行都不出现国家精确数字，
 *    smallCountryCount 只提示「存在」，不显示个数；
 * 4. 排行完整不依赖 numeric：无法绘制的国家仍出现在排行里，但绝不编造地图区域；
 * 5. ready / empty / unavailable / error 四种状态是四条不同文案，区块始终保留，
 *    error / unavailable 不显示国家数；未知状态不进入 data-status；
 * 6. 2D/3D 是真正的 tab/tabpanel，方向键可切换；2D 往返不重复拉取世界地图；
 *    3D 失败回到 2D；prefers-reduced-motion 下不启用动画。
 */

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

  const globe = {
    factoryCalls: 0,
    mounts: 0,
    lastProps: null as any,
    throwOnRender: false,
  };

  return { instances, make, globe };
});

vi.mock('../../../lib/echarts-map', () => ({
  echarts: { init: vi.fn(() => env.make()), registerMap: vi.fn() },
  registerWorldMap: vi.fn(() => Promise.resolve()),
  registerChinaMap: vi.fn(() => Promise.resolve()),
  WORLD_MAP_STANDARD_META: {
    approvalNo: '',
    basis: '底图按中国自然资源部标准地图规范修正（含台湾、钓鱼岛及南海诸岛），仅作访客分布示意，不作为行政划界依据',
  },
}));

// 组件用 echarts-core 的 chartTokens/watchTheme 取画布颜色；单测固定令牌值。
vi.mock('../../../lib/echarts-core', () => ({
  chartTokens: vi.fn(() => ({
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
  })),
  watchTheme: vi.fn(() => () => {}),
  isReducedMotion: vi.fn(
    () =>
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  ),
  withAlpha: vi.fn((color: string, alpha: number) => {
    const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
    if (!match) return color;
    const value = parseInt(match[1], 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }),
}));

// 用工厂函数计数证明：3D 组件在被渲染前不会被加载（React.lazy 的 import 是惰性的）。
// onReady 在真正挂载成功后触发（模拟引擎初始化完成，用于清除回退提示）。
vi.mock('../Globe3D', () => {
  env.globe.factoryCalls += 1;
  function MockGlobe3D(props: any) {
    env.globe.mounts += 1;
    env.globe.lastProps = props;
    React.useEffect(() => {
      if (!env.globe.throwOnRender) props.onReady?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    if (env.globe.throwOnRender) throw new Error('Failed to fetch dynamically imported module');
    return React.createElement(
      'div',
      { 'data-testid': 'globe-3d' },
      React.createElement(
        'button',
        { type: 'button', onClick: () => props.onFallback?.() },
        '模拟 3D 渲染失败',
      ),
    );
  }
  return { default: MockGlobe3D };
});

// jsdom 没有 ResizeObserver；ECharts 容器用它做尺寸同步。
class MockResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
global.ResizeObserver = MockResizeObserver as any;

import GeoObservatory from '../GeoObservatory';
import { registerWorldMap } from '../../../lib/echarts-map';

/** 真实形状的公开 DTO：只有 { key, level }，没有 views / uniqueVisitors。 */
const COUNTRIES = [
  { key: 'US', level: 'medium' },
  { key: 'CN', level: 'high' },
  { key: 'HK', level: 'high' }, // 合并进 CN，取最高档，不单独计数
  { key: 'JP', level: 'low' },
  { key: 'SM', level: 'low' }, // 无 numeric 映射：只进排行，不画地图
];

function lastInstance() {
  return env.instances.at(-1)!;
}

function latestOption(): any {
  return lastInstance().setOption.mock.calls.at(-1)![0];
}

function latestSetOptionCall(): any[] {
  return lastInstance().setOption.mock.calls.at(-1)!;
}

function dispatchedPayloads(): any[] {
  return lastInstance().dispatchAction.mock.calls.map((call) => call[0]);
}

async function waitForMap() {
  await waitFor(() => expect(env.instances.length).toBeGreaterThan(0));
  await waitFor(() => expect(lastInstance().setOption).toHaveBeenCalled());
  return latestOption();
}

function fireMapEvent(name: string, event = 'click') {
  // 直接调用 ECharts 事件处理器（不是 DOM 事件）：必须自己包 act，
  // 否则「地图点击 → 父组件 setState」会以 act 警告的形式漏到输出里。
  act(() => {
    lastInstance().handlers.get(event)?.({ name });
  });
}

function selectedKey() {
  return screen.getByRole('region', { name: '全球足迹' }).getAttribute('data-selected');
}

function renderObservatory(props: Record<string, unknown> = {}) {
  return render(<GeoObservatory countries={COUNTRIES} status="ready" {...props} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  env.instances.length = 0;
  // 每个用例都从「3D 尚未被 import」开始，断言不依赖用例顺序。
  env.globe.factoryCalls = 0;
  env.globe.mounts = 0;
  env.globe.lastProps = null;
  env.globe.throwOnRender = false;
});

afterEach(() => {
  cleanup();
});

describe('GeoObservatory', () => {
  it('默认 2D，且 3D 地球模块在用户主动切换前不会被加载', async () => {
    renderObservatory();
    await waitForMap();

    expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: '3D' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.queryByTestId('globe-3d')).toBeNull();
    expect(env.globe.factoryCalls).toBe(0);
    expect(env.globe.mounts).toBe(0);
    // 首屏只有 2D 地图，没有 three 相关渲染。
    expect(screen.getByRole('img', { name: '国际访客地理分布地图' })).toBeTruthy();
  });

  it('点击排行：地图派发 geoSelect、region data-selected 与详情同步更新', async () => {
    renderObservatory();
    await waitForMap();

    expect(selectedKey()).toBe('none');
    fireEvent.click(screen.getByRole('button', { name: /中国/ }));
    await waitFor(() => expect(selectedKey()).toBe('CN'));

    // 真实 ECharts 用 selectedMap 缓存选中，运行期必须靠动作同步。
    expect(dispatchedPayloads()).toContainEqual({ type: 'geoSelect', name: '中国', geoIndex: 0 });
    expect(latestOption().geo.selectedMode).toBe('single');
    expect(latestOption().series[0].data.some((d: any) => d.regionId === 'SM')).toBe(false);

    const detail = screen.getByTestId('geo-detail');
    expect(within(detail).getByText('已选中：')).toBeTruthy();
    expect(within(detail).getByText('热度：高')).toBeTruthy();
    expect(screen.getByRole('button', { name: /中国/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('地图事件（点击区域）反过来更新排行选中与详情', async () => {
    renderObservatory();
    await waitForMap();

    fireMapEvent('美国');
    await waitFor(() => expect(selectedKey()).toBe('US'));

    expect(dispatchedPayloads()).toContainEqual({ type: 'geoSelect', name: '美国', geoIndex: 0 });
    expect(screen.getByRole('button', { name: /美国/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByTestId('geo-detail')).getByText('热度：中')).toBeTruthy();
  });

  it('地图区域没有热度数据时忽略点击，不虚构等级', async () => {
    renderObservatory();
    await waitForMap();

    fireMapEvent('蒙古');
    await waitFor(() => expect(screen.getByTestId('geo-detail')).toBeTruthy());
    expect(selectedKey()).toBe('none');
    // ECharts 自行 toggle 的状态会被纠正回「未选中」。
    expect(dispatchedPayloads()).toContainEqual({ type: 'geoUnSelect', name: '蒙古', geoIndex: 0 });
  });

  it('排行完整不依赖 numeric：无映射国家仍在排行，只是不画地图', async () => {
    renderObservatory({ smallCountryCount: 3 });
    await waitForMap();

    const smButton = screen.getByRole('button', { name: /SM/ });
    expect(smButton.textContent).toBe('SM热度：低');

    const option = latestOption();
    const drawnNames = option.series[0].data.map((d: any) => d.name);
    expect(drawnNames).toContain('中国');
    expect(drawnNames).toContain('美国');
    expect(drawnNames).not.toContain('SM');

    // 排行条目本身没有任何数值；smallCountryCount 只提示存在，不显示个数。
    expect(smButton.textContent).not.toMatch(/\d/);
    const note = screen.getByTestId('geo-small-note');
    expect(note.textContent).toMatch(/未在此展示/);
    expect(note.textContent).not.toMatch(/\d/);
  });

  it('HK/TW/MO 合并进 CN 并取最高档（不回退）', async () => {
    renderObservatory({
      countries: [
        { key: 'CN', level: 'low' },
        { key: 'HK', level: 'high' },
        { key: 'MO', level: 'medium' },
      ],
    });
    const option = await waitForMap();

    const cnRow = option.series[0].data.filter((d: any) => d.regionId === '156');
    expect(cnRow).toHaveLength(1);
    expect(cnRow[0].level).toBe('high');
    expect(cnRow[0].value).toBe(3);
    // 中国只出现一次，且是唯一含「中国」的排行按钮。
    expect(screen.getAllByRole('button', { name: /中国/ })).toHaveLength(1);
    expect(within(screen.getByTestId('geo-ranking')).getByText('热度：高')).toBeTruthy();
  });

  it('2D/3D 是 tab/tabpanel 关联（aria-controls 只指向存在面板），方向键切换且不会自动进入 3D', async () => {
    renderObservatory();
    await waitForMap();

    const tab2d = screen.getByRole('tab', { name: '2D' });
    const tab3d = screen.getByRole('tab', { name: '3D' });
    expect(tab2d.getAttribute('aria-controls')).toBeTruthy();
    expect(document.getElementById(tab2d.getAttribute('aria-controls')!)?.getAttribute('role')).toBe('tabpanel');
    // 未激活的 3D tab 不能引用不存在的面板。
    expect(tab3d.getAttribute('aria-controls')).toBeNull();

    fireEvent.keyDown(tab2d, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: '3D' }).getAttribute('aria-selected')).toBe('true'));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());
    // 焦点跟随选中项。
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '3D' }));

    fireEvent.keyDown(screen.getByRole('tab', { name: '3D' }), { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
  });

  it('2D 与 3D 往返切换不重复拉取世界地图', async () => {
    renderObservatory();
    await waitForMap();
    expect(vi.mocked(registerWorldMap)).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: '2D' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));

    expect(vi.mocked(registerWorldMap)).toHaveBeenCalledTimes(1);
  });

  it('3D 渲染失败时回到 2D，不整页刷新，地图与排行都还在', async () => {
    renderObservatory();
    await waitForMap();

    fireEvent.click(screen.getByRole('tab', { name: '3D' }));
    await waitFor(() => expect(screen.getByTestId('globe-3d')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '模拟 3D 渲染失败' }));

    await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
    await waitForMap();
    expect(screen.queryByText('重新加载')).toBeNull();
    // 回退只影响地图模式：排行仍然完整。
    expect(screen.getByTestId('geo-ranking')).toBeTruthy();
    expect(screen.getByRole('img', { name: '国际访客地理分布地图' })).toBeTruthy();
  });

  it('3D chunk 渲染异常由错误边界兜住：自动回 2D，保留地图与排行', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    env.globe.throwOnRender = true;
    try {
      renderObservatory();
      await waitForMap();

      fireEvent.click(screen.getByRole('tab', { name: '3D' }));
      await waitFor(() => expect(screen.getByRole('tab', { name: '2D' }).getAttribute('aria-selected')).toBe('true'));
      await waitForMap();

      expect(screen.getByRole('img', { name: '国际访客地理分布地图' })).toBeTruthy();
      expect(screen.getByTestId('geo-ranking')).toBeTruthy();
      expect(screen.getByRole('status').textContent).toContain('已切换回 2D');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('支持缩放与复位：缩放走 geoRoam，复位重建默认视野且重放选中', async () => {
    renderObservatory();
    const initial = await waitForMap();
    expect(initial.geo.zoom).toBe(1.2);

    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    const zoomCall = lastInstance().dispatchAction.mock.calls.at(-1)![0];
    expect(zoomCall.type).toBe('geoRoam');
    expect(zoomCall.zoom).toBeGreaterThan(1);

    fireEvent.click(screen.getByRole('button', { name: '缩小' }));
    expect(lastInstance().dispatchAction.mock.calls.at(-1)![0].zoom).toBeLessThan(1);

    fireEvent.click(screen.getByRole('button', { name: '复位' }));
    const [resetOption, resetOpts] = latestSetOptionCall();
    expect(resetOption.geo.zoom).toBe(1.2);
    expect(resetOpts.notMerge).toBe(true);
  });

  it('热度图例固定为低/中/高，tooltip 不出现任何精确数字', async () => {
    renderObservatory();
    const option = await waitForMap();

    const legend = screen.getByRole('list', { name: '热度图例' });
    expect(within(legend).getByText('低')).toBeTruthy();
    expect(within(legend).getByText('中')).toBeTruthy();
    expect(within(legend).getByText('高')).toBeTruthy();

    const formatter = option.tooltip.formatter as (params: any) => string;
    const high = formatter({ name: '中国', data: { level: 'high', weight: 3 } });
    expect(high).toContain('热度：高');
    expect(high).not.toMatch(/\d/);
    expect(high).not.toMatch(/浏览量|独立访客|NaN|undefined/);

    const empty = formatter({ name: '蒙古', data: {} });
    expect(empty).toContain('暂无数据');
    expect(empty).not.toMatch(/\d/);
  });

  it('选择详情只在有权限时暴露下钻入口，且回调携带国家代码', async () => {
    const onDrilldown = vi.fn();
    renderObservatory({ canDrilldown: true, onDrilldown });
    // 先等异步地图注册落地：它的 setState 若发生在断言之后就会变成 act 警告。
    await waitForMap();

    fireEvent.click(screen.getByRole('button', { name: /美国/ }));
    fireEvent.click(screen.getByRole('button', { name: '查看明细' }));
    expect(onDrilldown).toHaveBeenCalledWith('US');
  });

  it('公开用户看不到下钻入口，但详情仍保留', async () => {
    renderObservatory({ canDrilldown: false });
    await waitForMap();
    fireEvent.click(screen.getByRole('button', { name: /美国/ }));

    expect(within(screen.getByTestId('geo-detail')).getByText('热度：中')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '查看明细' })).toBeNull();
  });

  it('清除选中后地图收到 geoUnSelect，排行同时回到未选中状态', async () => {
    renderObservatory();
    await waitForMap();

    fireEvent.click(screen.getByRole('button', { name: /中国/ }));
    await waitFor(() => expect(selectedKey()).toBe('CN'));
    fireEvent.click(screen.getByRole('button', { name: '清除选中' }));

    await waitFor(() => expect(selectedKey()).toBe('none'));
    expect(dispatchedPayloads()).toContainEqual({ type: 'geoUnSelect', name: '中国', geoIndex: 0 });
    expect(screen.getByRole('button', { name: /中国/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('ready / empty / unavailable / error 是四种不同文案，区块始终保留', async () => {
    const { rerender } = render(<GeoObservatory countries={[]} status="unavailable" />);
    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByText(/地理数据未配置/)).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();

    rerender(<GeoObservatory countries={[]} status="empty" />);
    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByText(/当前范围无地理数据/)).toBeTruthy();

    rerender(<GeoObservatory countries={[]} status="ready" />);
    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByText(/没有可展示的国家/)).toBeTruthy();
    expect(screen.queryByText(/当前范围无地理数据/)).toBeNull();
  });

  it('status 只暴露合法枚举；error / unavailable 不显示国家数', () => {
    const { rerender } = render(
      <GeoObservatory countries={COUNTRIES} status={'loading' as string} />,
    );
    const region = screen.getByRole('region', { name: '全球足迹' });
    // 未知状态不落进 data-status（只允许四态枚举）。
    expect(region.getAttribute('data-status')).toBe('ready');

    rerender(<GeoObservatory countries={COUNTRIES} status="error" onRetry={vi.fn()} />);
    expect(screen.getByRole('region', { name: '全球足迹' }).getAttribute('data-status')).toBe('error');
    expect(screen.queryByText(/个国家 \/ 地区/)).toBeNull();

    rerender(<GeoObservatory countries={COUNTRIES} status="unavailable" />);
    expect(screen.getByRole('region', { name: '全球足迹' }).getAttribute('data-status')).toBe('unavailable');
    expect(screen.queryByText(/个国家 \/ 地区/)).toBeNull();
  });

  it('heading id 按实例唯一（同页出现多个观测站不会重复 id）', async () => {
    render(
      <>
        <GeoObservatory countries={COUNTRIES} status="ready" />
        <GeoObservatory countries={COUNTRIES} status="ready" />
      </>,
    );
    // 两个实例都完成异步地图注册，避免断言后落下的 setState 变成 act 警告。
    await waitFor(() => {
      expect(env.instances.length).toBe(2);
      expect(env.instances.every((instance) => instance.setOption.mock.calls.length > 0)).toBe(true);
    });
    const headings = screen.getAllByRole('heading', { name: '全球足迹' });
    expect(headings).toHaveLength(2);
    expect(headings[0].id).not.toBe(headings[1].id);
    for (const heading of headings) {
      expect(document.getElementById(heading.id)).toBe(heading);
    }
  });

  it('错误状态保留区块并可重试，重试只回调 onRetry、不刷新页面', async () => {
    const onRetry = vi.fn();
    render(<GeoObservatory countries={[]} status="error" onRetry={onRetry} />);

    expect(screen.getByRole('region', { name: '全球足迹' })).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('重新加载')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试地理数据' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('prefers-reduced-motion 下关闭地图动画，且不会自动进入 3D', async () => {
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
      renderObservatory();
      const option = await waitForMap();
      expect(option.animation).toBe(false);
      expect(option.animationDurationUpdate).toBe(0);
      expect(env.globe.mounts).toBe(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
