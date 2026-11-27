import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * 共享 ECharts 运行时契约（设计 §4.3）。
 *
 * 真实 ECharts 需要 canvas / 真实布局，jsdom 无法初始化；这里 mock 掉
 * `echarts/core` 的 init/use，只锁定我们的封装层：
 * - 零尺寸 / 已脱离文档的容器不得 resize（ECharts 无法反解零尺寸变换）；
 * - on 返回可取消订阅，dispatch 走 dispatchAction；
 * - 令牌从 `--sf-*` 读取，读不到用浅色回退值；
 * - 主题变化可监听且可取消；
 * - 减少动态效果使用 matchMedia，SSR 环境安全。
 */

const echartsMock = vi.hoisted(() => {
  const instance = {
    setOption: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    dispatchAction: vi.fn(),
  };
  return {
    instance,
    init: vi.fn(() => instance),
    use: vi.fn(),
    registerMap: vi.fn(),
  };
});

vi.mock('echarts/core', () => ({
  init: echartsMock.init,
  use: echartsMock.use,
  registerMap: echartsMock.registerMap,
}));
vi.mock('echarts/charts', () => ({ LineChart: {} }));
vi.mock('echarts/components', () => ({
  GridComponent: {},
  TooltipComponent: {},
  LegendComponent: {},
  DataZoomComponent: {},
}));
vi.mock('echarts/renderers', () => ({ CanvasRenderer: {} }));

import { chartTokens, initChart, isReducedMotion, watchTheme } from '../echarts-core';

function makeContainer(width = 640, height = 280): HTMLDivElement {
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: height, configurable: true });
  document.body.appendChild(container);
  return container;
}

describe('echarts-core', () => {
  beforeEach(() => {
    echartsMock.init.mockClear();
    echartsMock.instance.setOption.mockReset();
    echartsMock.instance.resize.mockReset();
    echartsMock.instance.dispose.mockReset();
    echartsMock.instance.on.mockReset();
    echartsMock.instance.off.mockReset();
    echartsMock.instance.dispatchAction.mockReset();
    document.documentElement.removeAttribute('class');
    document.documentElement.style.removeProperty('--sf-accent');
    document.documentElement.style.removeProperty('--sf-ink');
    document.documentElement.style.removeProperty('--sf-ink-2');
    document.documentElement.style.removeProperty('--sf-unrelated');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('registers line/grid/tooltip/legend/dataZoom once on the canvas renderer', () => {
    expect(echartsMock.use).toHaveBeenCalled();
    const registered = echartsMock.use.mock.calls.flatMap((call) => call[0]);
    expect(registered.length).toBeGreaterThanOrEqual(5);
  });

  it('resizes only when the container still has layout', () => {
    const container = makeContainer();
    const chart = initChart(container)!;
    expect(chart).toBeTruthy();

    chart.resize();
    expect(echartsMock.instance.resize).toHaveBeenCalledTimes(1);

    Object.defineProperty(container, 'clientWidth', { value: 0, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 0, configurable: true });
    chart.resize();
    expect(echartsMock.instance.resize).toHaveBeenCalledTimes(1);

    Object.defineProperty(container, 'clientWidth', { value: 640, configurable: true });
    container.remove();
    chart.resize();
    expect(echartsMock.instance.resize).toHaveBeenCalledTimes(1);
  });

  it('forwards setOption / on / dispatch / dispose to the ECharts instance', () => {
    const chart = initChart(makeContainer())!;
    chart.setOption({ series: [] }, { notMerge: true });
    expect(echartsMock.instance.setOption).toHaveBeenCalledWith({ series: [] }, { notMerge: true });

    const handler = vi.fn();
    const off = chart.on('click', handler);
    expect(echartsMock.instance.on).toHaveBeenCalledWith('click', handler);
    off();
    expect(echartsMock.instance.off).toHaveBeenCalledWith('click', handler);

    chart.dispatch('highlight', { seriesIndex: 0 });
    expect(echartsMock.instance.dispatchAction).toHaveBeenCalledWith({ type: 'highlight', seriesIndex: 0 });

    chart.dispose();
    expect(echartsMock.instance.dispose).toHaveBeenCalledTimes(1);
  });

  it('reads --sf-* tokens at option creation time and falls back safely', () => {
    const fallback = chartTokens();
    expect(fallback.accent).toMatch(/^#[0-9a-f]{6}$/i);

    document.documentElement.style.setProperty('--sf-accent', '#123456');
    document.documentElement.style.setProperty('--sf-ink', '#abcdef');
    document.documentElement.style.setProperty('--sf-ink-2', '#112233');
    const themed = chartTokens();
    expect(themed.accent).toBe('#123456');
    expect(themed.ink).toBe('#abcdef');
    // ink2 / ink3 的变量名带连字符，必须显式映射而不是机械 kebab。
    expect(themed.ink2).toBe('#112233');
    // 画布字体必须有值：ECharts 不继承页面 font-family。
    expect(themed.mono).toBeTruthy();
  });

  it('notifies theme listeners only when resolved tokens actually change', async () => {
    const listener = vi.fn();
    const stop = watchTheme(listener);

    // 无关的根元素 style 变化（滚动进度、调试样式等）不应触发重画。
    document.documentElement.style.setProperty('--sf-unrelated', '1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listener).not.toHaveBeenCalled();

    document.documentElement.style.setProperty('--sf-accent', '#ff0000');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

    stop();
    document.documentElement.style.setProperty('--sf-accent', '#00ff00');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('detects reduced motion without throwing outside a browser', () => {
    const original = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    expect(isReducedMotion()).toBe(true);

    Object.defineProperty(window, 'matchMedia', { configurable: true, value: original });
  });
});
