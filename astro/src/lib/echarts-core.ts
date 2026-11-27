/**
 * 观测站共享 ECharts 运行时（设计 §4.3 / §9.2）。
 *
 * 地图与趋势图共用同一个渲染入口，按需注册，避免把完整 ECharts（~1MB）
 * 塞进首屏：
 * - 地图：MapChart / Geo / VisualMap（见 `echarts-map.ts`）；
 * - 趋势：LineChart / Grid / Tooltip / Legend / DataZoom / CanvasRenderer。
 *
 * 这个模块同时收敛了所有「画布无法自己处理」的浏览器问题：
 * - ECharts 画布不解析 CSS 变量，颜色必须在建 option 时从 `--sf-*` 取值；
 * - 切换主题 / 面板隐藏时 `ResizeObserver` 会送来零尺寸，ECharts 无法反解，
 *   必须在封装层忽略；
 * - `prefers-reduced-motion` 下关闭动画；
 * - SSR 阶段绝不初始化实例。
 */

import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';

// 只在模块加载时注册一次；重复注册同一组件是幂等的。
echarts.use([
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  CanvasRenderer,
]);

export type ChartTokenKey =
  | 'surface'
  | 'ink'
  | 'ink2'
  | 'ink3'
  | 'line'
  | 'lineStrong'
  | 'lineSoft'
  | 'accent'
  | 'accentInk'
  | 'danger'
  | 'warning'
  | 'success';

export type ChartTokens = Record<ChartTokenKey, string> & {
  /**
   * 画布字体。ECharts 不会继承页面 `font-family`：不显式设置时坐标轴/图例
   * 会落到浏览器默认衬线字体。数字密集的趋势图用与页面一致的 mono 字体
   * 更易读，也避免与表格的 `tabular-nums` 视觉割裂。
   */
  mono: string;
};

/**
 * 令牌 → CSS 变量名。必须显式映射：`ink2` / `ink3` 对应的变量是
 * `--sf-ink-2` / `--sf-ink-3`，机械转 kebab 会读成不存在的 `--sf-ink2`。
 */
const TOKEN_VARS: Record<ChartTokenKey, string> = {
  surface: '--sf-surface',
  ink: '--sf-ink',
  ink2: '--sf-ink-2',
  ink3: '--sf-ink-3',
  line: '--sf-line',
  lineStrong: '--sf-line-strong',
  lineSoft: '--sf-line-soft',
  accent: '--sf-accent',
  accentInk: '--sf-accent-ink',
  danger: '--sf-danger',
  warning: '--sf-warning',
  success: '--sf-success',
};

/** 令牌读取失败时的回退值：与 `global.css` 浅色主题完全一致。 */
const TOKEN_FALLBACKS: ChartTokens = {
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
  mono: "'Geist Mono Variable', 'Fira Code', ui-monospace, monospace",
};

/** 字体令牌不是 `--sf-*` 颜色，单独读取；与 `global.css` 的 `--font-mono` 对齐。 */
const MONO_VAR = '--font-mono';

/**
 * 读一个 `--sf-*` 令牌。
 *
 * 先读 `documentElement.style` 的内联值（主题切换脚本与测试都会写内联），
 * 再读计算值；computed style 拿不到时才用与浅色主题同值的回退，
 * 从而保证图表颜色在深浅主题下都成立，而不是只在暗色下可读。
 */
function readToken(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const root = document.documentElement;
  const inline = root.style.getPropertyValue(name).trim();
  if (inline) return inline;
  const computed = getComputedStyle(root).getPropertyValue(name).trim();
  return computed || fallback;
}

/** 在创建 option 时解析当前主题下的画布令牌（不要缓存到模块级）。 */
export function chartTokens(): ChartTokens {
  const tokens = {} as ChartTokens;
  for (const key of Object.keys(TOKEN_VARS) as ChartTokenKey[]) {
    tokens[key] = readToken(TOKEN_VARS[key], TOKEN_FALLBACKS[key]);
  }
  tokens.mono = readToken(MONO_VAR, TOKEN_FALLBACKS.mono);
  return tokens;
}

/** 把 `#rrggbb` 令牌变成半透明 rgba，用于面积填充；非 hex 原样返回。 */
export function withAlpha(color: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return color;
  const value = parseInt(match[1], 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 趋势图渲染后的稳定句柄：组件只依赖这五个方法，便于测试与降级。 */
export interface ObservatoryChart {
  setOption(option: EChartsOption, opts?: { notMerge?: boolean; lazyUpdate?: boolean }): void;
  resize(): void;
  dispose(): void;
  on(event: string, handler: (params: any) => void): () => void;
  dispatch(action: string, payload?: Record<string, unknown>): void;
}

/**
 * 初始化一个 ECharts 实例。
 *
 * SSR / 无容器时返回 `null`，调用方必须降级到表格。`resize()` 自带零尺寸与
 * 脱离文档守卫：模式切换或面板折叠时浏览器仍可能送来一次迟到通知，
 * 此时 resize 只会让画布进入无法恢复的 0×0 变换。
 */
export function initChart(container: HTMLElement): ObservatoryChart | null {
  if (typeof window === 'undefined' || !container) return null;

  const instance = echarts.init(container, undefined, {
    renderer: 'canvas',
    useDirtyRect: true,
  });

  return {
    setOption(option, opts) {
      instance.setOption(option, opts);
    },
    resize() {
      if (!container.isConnected) return;
      if (container.clientWidth <= 0 || container.clientHeight <= 0) return;
      instance.resize();
    },
    dispose() {
      instance.dispose();
    },
    on(event, handler) {
      instance.on(event as never, handler as never);
      return () => instance.off(event as never, handler as never);
    },
    dispatch(action, payload) {
      instance.dispatchAction({ type: action, ...payload } as never);
    },
  };
}

/** 是否要求减少动态效果；SSR / 不支持 matchMedia 的环境一律 false。 */
export function isReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** 比较两份已解析的令牌，判断“主题真的变了吗”。 */
function tokensEqual(a: ChartTokens, b: ChartTokens): boolean {
  for (const key of Object.keys(a) as Array<keyof ChartTokens>) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * 监听主题变化：根元素 class / data-theme / style 变化，以及系统配色偏好。
 * 返回取消订阅函数；画布颜色不能只算一次，否则切主题后图表仍是旧色。
 *
 * 只在解析后的令牌**确实变化**时才通知：根元素 `style` 会被主题脚本之外的
 * 代码频繁改写（如滚动进度、调试样式），按属性变化直接重画会白白重建图表。
 */
export function watchTheme(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};

  let snapshot = chartTokens();
  const notifyIfTokensChanged = () => {
    const next = chartTokens();
    if (tokensEqual(snapshot, next)) return;
    snapshot = next;
    listener();
  };

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(notifyIfTokensChanged);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    });
  }

  let media: MediaQueryList | null = null;
  if (typeof window.matchMedia === 'function') {
    media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener?.('change', notifyIfTokensChanged);
  }

  return () => {
    observer?.disconnect();
    media?.removeEventListener?.('change', notifyIfTokensChanged);
  };
}

export { echarts };
export type EChartsInstance = ReturnType<typeof echarts.init>;
