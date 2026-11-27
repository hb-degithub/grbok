import React, {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useId,
  memo,
  lazy,
  Suspense,
} from 'react';
import { echarts, registerWorldMap, type EChartsInstance } from '../../lib/echarts-map';
import { playMapTransition } from '../../lib/map-particles';
import type { EChartsOption } from 'echarts';
import { ALPHA2_TO_ZH_NAME } from '../../lib/geoConstants';
import { GEO_LEVEL_LABELS, isGeoLevel, type GeoMapDatum } from '../../lib/services/statsService';

// 懒加载 3D 地球组件（Three.js ~600KB，避免阻塞首屏）
const Globe3D = lazy(() => import('./Globe3D'));

/**
 * 双模式访客地理分布地图
 * - 2D 模式：ECharts 平面地图（真实 world-zh.json，标准边界 + CN 合并）
 * - 3D 模式：Three.js 粒子地球（世界）
 *
 * 技术：ECharts 地图渲染 + Three.js 粒子地球 + D3 辅助动画过渡
 *
 * 配色：ECharts 画布无法直接解析 CSS 变量，因此在构建 option 时从
 * document.documentElement 读取 --sf-* 令牌，得到与深浅主题一致的颜色；
 * 读取不到时退回令牌同值的字面量。
 *
 * 2026-11 公开地理改为「低 / 中 / 高」三档热度：色阶用等级映射的固定权重
 * 1 / 2 / 3（不是浏览量），tooltip 只显示「热度：低 / 中 / 高」，不出现精确数字。
 *
 * 交互契约（设计 §4.2）：
 * - `selectedCountry` / `onSelect` 与国家排行共享同一个选中状态；
 * - 点击地图区域、点击排行、键盘操作都能联动，地图选中写进 `geo.regions[].selected`；
 * - 提供缩放 / 缩小 / 复位与固定三档热度图例；
 * - 2D 与 3D 是真正的 tab / tabpanel，方向键可切换；2D 往返不重复拉取地图数据；
 * - 3D 失败（WebGL 不可用 / 初始化异常）回到 2D，不整页刷新；
 * - `prefers-reduced-motion` 下关闭动画与粒子过渡。
 */

/** `country` 是 ISO alpha-2 代码，用于把地图区域与排行选中状态对上号。 */
export interface DualModeWorldDatum extends GeoMapDatum {
  country?: string;
}

interface DualModeGeoMapProps {
  /** 可绘制数据：ISO numeric code → 公开热度等级（weight 仅用于色阶） */
  worldData: Record<string, DualModeWorldDatum>;
  /** 受控选中：ISO alpha-2 国家代码；`undefined` 时组件内部维护选中状态。 */
  selectedCountry?: string | null;
  /** 地图点击回传国家代码；点中没有热度数据的区域时不会触发。 */
  onSelect?: (countryKey: string | null) => void;
}

type RenderMode = '2d' | '3d';

/** 令牌读取失败时的回退值：与 global.css 的浅色主题令牌一致。 */
const TOKEN_FALLBACK = {
  surface: '#ffffff',
  ink: '#16191d',
  ink2: '#454f59',
  ink3: '#5f6a75',
  line: '#d3d9df',
  lineStrong: '#b3bcc5',
  lineSoft: '#e3e7eb',
  accent: '#0b6d76',
} as const;

/** 世界地图默认视野：复位按钮与 tooltip 都引用它，避免出现两套魔法数字。 */
const DEFAULT_GEO_ZOOM = 1.2;
const ZOOM_STEP = 1.4;

/**
 * 世界地图中文名 → ISO alpha-2。HK / TW / MO 在 geoConstants 里也映射到「中国」，
 * 这里保证反查结果始终是 CN（接口、排行、地图共用同一合并规则）。
 */
const NAME_TO_COUNTRY: Record<string, string> = {};
for (const [key, name] of Object.entries(ALPHA2_TO_ZH_NAME)) {
  if (!NAME_TO_COUNTRY[name] || key === 'CN') NAME_TO_COUNTRY[name] = key;
}

function readToken(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function parseHex(value: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  const num = parseInt(match[1], 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

/** 在两个 #rrggbb 之间插值；weight=0 取 from，weight=1 取 to。 */
function mixHex(from: string, to: string, weight: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  if (!a || !b) return weight >= 0.5 ? to : from;
  const mixed: [number, number, number] = [
    Math.round(a[0] + (b[0] - a[0]) * weight),
    Math.round(a[1] + (b[1] - a[1]) * weight),
    Math.round(a[2] + (b[2] - a[2]) * weight),
  ];
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

/** 强调色的低透明度版本；令牌不是 6 位 hex 时原样返回。 */
function withAlpha(value: string, alpha: number): string {
  const rgb = parseHex(value);
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : value;
}

/** 是否要求减少动态效果；SSR / 不支持 matchMedia 的环境一律 false。 */
function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function DualModeGeoMap({ worldData, selectedCountry, onSelect }: DualModeGeoMapProps) {
  // 默认用 2D：3D 球体要额外拉 three-vendor（≈192KB）并产生主线程长任务，
  // 而 2D 已经能表达同样的地理分布。用户仍可一键切到 3D，功能不减。
  const [renderMode, setRenderMode] = useState<RenderMode>('2d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [fallbackNotice, setFallbackNotice] = useState(false);
  const [internalSelected, setInternalSelected] = useState<string | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<EChartsInstance | null>(null);
  const uid = useId();
  const tab2dRef = useRef<HTMLButtonElement>(null);
  const tab3dRef = useRef<HTMLButtonElement>(null);

  const controlled = selectedCountry !== undefined;
  const selected = controlled ? selectedCountry : internalSelected;

  const selectedName = useMemo(() => {
    if (!selected) return null;
    for (const datum of Object.values(worldData)) {
      if ((datum.country ?? NAME_TO_COUNTRY[datum.name]) === selected) return datum.name;
    }
    return null;
  }, [selected, worldData]);

  // 数据与选中状态放进 ref：地图事件监听只绑定一次，避免频繁重建实例。
  const worldDataRef = useRef(worldData);
  worldDataRef.current = worldData;
  const selectRef = useRef<(key: string | null) => void>(() => {});
  selectRef.current = (key: string | null) => {
    if (!controlled) setInternalSelected(key);
    onSelect?.(key);
  };

  // 注册世界地图数据（仅 2D 需要）。Promise 在 echarts-map 内缓存，
  // 组件层再记一次 mapReady：3D→2D 往返不重复触发 fetch。
  useEffect(() => {
    if (renderMode !== '2d' || mapReady) return;

    let cancelled = false;
    setLoading(true);

    registerWorldMap()
      .then(() => {
        if (cancelled) return;
        setMapReady(true);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError('地图数据加载失败，请重试');
        setLoading(false);
      });

    return () => { cancelled = true; };
  }, [renderMode, mapReady, attempt]);

  // 构建 ECharts 配置
  const buildOption = useCallback((): EChartsOption => {
    // value 使用固定等级权重（1/2/3），仅供 visualMap 取色，不代表浏览量。
    const seriesData = Object.entries(worldData).map(([id, data]) => ({
      name: data.name,
      value: data.weight,
      level: data.level,
      regionId: id,
      country: data.country ?? NAME_TO_COUNTRY[data.name],
    }));

    const reduced = prefersReducedMotion();

    // 从 CSS 令牌解析画布颜色（画布不解析 var()，必须取计算值）。
    const surface = readToken('--sf-surface', TOKEN_FALLBACK.surface);
    const ink = readToken('--sf-ink', TOKEN_FALLBACK.ink);
    const ink2 = readToken('--sf-ink-2', TOKEN_FALLBACK.ink2);
    const ink3 = readToken('--sf-ink-3', TOKEN_FALLBACK.ink3);
    const line = readToken('--sf-line', TOKEN_FALLBACK.line);
    const lineStrong = readToken('--sf-line-strong', TOKEN_FALLBACK.lineStrong);
    const lineSoft = readToken('--sf-line-soft', TOKEN_FALLBACK.lineSoft);
    const accent = readToken('--sf-accent', TOKEN_FALLBACK.accent);

    // 三档热度的固定颜色：权重越接近强调色越热，中性灰阶表示无数据。
    const levelColor = (weight: number) => mixHex(accent, surface, weight);

    return {
      animation: !reduced,
      animationDurationUpdate: reduced ? 0 : 600,
      animationEasingUpdate: 'cubicInOut',
      tooltip: {
        trigger: 'item',
        backgroundColor: surface,
        borderColor: line,
        borderWidth: 1,
        padding: [8, 12],
        textStyle: { color: ink, fontSize: 13 },
        formatter: (params: any) => {
          const { name, data: itemData } = params;
          const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c: string) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
          const level = itemData?.level;
          // 只有等级：只给档位文案，绝不显示浏览量或独立访客。
          if (!isGeoLevel(level)) return `<b>${esc(name)}</b><br/>暂无数据`;
          // 注意：不要在这里写内联数值样式（opacity:0.65 之类），
          // 否则「tooltip 不出现任何数字」的断言会被 CSS 数字误伤。
          return `<b>${esc(name)}</b><br/>热度：${GEO_LEVEL_LABELS[level]}`
            + '<br/><small>热度等级，不含精确访问量</small>';
        },
      },
      // 固定三档：权重 1/2/3 与「低/中/高」一一对应，不随数据连续伸缩。
      visualMap: {
        type: 'piecewise',
        pieces: [
          { value: 1, label: '低', color: levelColor(0.7) },
          { value: 2, label: '中', color: levelColor(0.4) },
          { value: 3, label: '高', color: levelColor(0.08) },
        ],
        textStyle: { color: ink3, fontSize: 11 },
        left: 16,
        bottom: 16,
        itemWidth: 12,
        itemHeight: 12,
        calculable: false,
      },
      geo: {
        map: 'world',
        roam: true,
        zoom: DEFAULT_GEO_ZOOM,
        scaleLimit: { min: 0.8, max: 8 },
        label: {
          show: false,
          fontSize: 9,
          color: ink2,
        },
        // 选中状态与排行共享：写进 option 的 regions[].selected，ECharts 负责高亮。
        regions: seriesData.map((datum) => ({
          name: datum.name,
          selected: Boolean(selectedName) && datum.name === selectedName,
        })),
        select: {
          itemStyle: {
            areaColor: withAlpha(accent, 0.32),
            borderColor: accent,
            borderWidth: 1.5,
          },
          label: { show: true, color: ink, fontWeight: 'bold' },
        },
        itemStyle: {
          areaColor: lineSoft,
          borderColor: lineStrong,
          borderWidth: 0.5,
        },
        emphasis: {
          itemStyle: {
            areaColor: withAlpha(accent, 0.18),
            borderColor: accent,
            borderWidth: 1.5,
          },
          label: { show: true, color: ink, fontWeight: 'bold' },
        },
      },
      series: [
        {
          type: 'map',
          map: 'world',
          geoIndex: 0,
          data: seriesData,
        },
      ],
    };
  }, [worldData, selectedName]);
  const buildRef = useRef(buildOption);
  buildRef.current = buildOption;

  // 初始化 ECharts 实例（仅 2D 模式）
  useEffect(() => {
    if (renderMode !== '2d' || loading || error || !mapReady || !chartRef.current) return;

    const container = chartRef.current;
    const instance = echarts.init(container, undefined, {
      renderer: 'canvas',
      useDirtyRect: true,
    });
    chartInstance.current = instance;

    let disposed = false;
    const resizeObserver = new ResizeObserver(() => {
      // Mode transitions can enqueue one last observer delivery after layout is gone.
      // ECharts cannot invert a zero-sized geographic transform.
      if (disposed || !container.isConnected || container.clientWidth <= 0 || container.clientHeight <= 0) return;
      instance.resize();
    });
    resizeObserver.observe(container);

    const handleClick = (params: unknown) => {
      const name = (params as { name?: string } | null)?.name;
      if (!name) return;
      // 只允许选中当前有热度数据的区域：没有等级的国家不虚构档位。
      const key = Object.values(worldDataRef.current).find((datum) => datum.name === name);
      if (!key) return;
      const countryKey = key.country ?? NAME_TO_COUNTRY[name];
      if (!countryKey) return;
      selectRef.current(countryKey);
    };
    instance.on('click', handleClick);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      instance.off('click', handleClick);
      instance.dispose();
      chartInstance.current = null;
    };
  }, [loading, error, mapReady, renderMode]);

  // 数据 / 选中状态变化时重画；merge 保留用户的缩放与平移。
  useEffect(() => {
    if (renderMode !== '2d' || !chartInstance.current || loading || error) return;
    chartInstance.current.setOption(buildOption(), { notMerge: false });
  }, [buildOption, loading, error, renderMode]);

  // 模式切换（粒子破碎→聚合过渡动画）
  const [transitioning, setTransitioning] = useState(false);
  const transitionRef = useRef<{ destroy: () => void } | null>(null);

  useEffect(() => {
    return () => {
      transitionRef.current?.destroy();
      transitionRef.current = null;
    };
  }, []);

  const enterMode = useCallback((newRenderMode: RenderMode) => {
    setRenderMode(newRenderMode);
    if (newRenderMode === '2d' && !mapReady) {
      setLoading(true);
      setError(null);
    }
  }, [mapReady]);

  // 渲染模式切换（带粒子过渡动画；减少动效时直接切换）
  const handleRenderModeSwitch = useCallback(async (newRenderMode: RenderMode) => {
    if (newRenderMode === renderMode || transitioning) return;

    if (prefersReducedMotion()) {
      enterMode(newRenderMode);
      return;
    }

    // 找到当前渲染的容器元素用于粒子采样
    const currentContainer = chartRef.current?.closest('.relative') as HTMLElement | null;
    const sourceCanvas = currentContainer?.querySelector('canvas');

    if (sourceCanvas && currentContainer) {
      // 有 Canvas 可采样，使用粒子过渡动画
      setTransitioning(true);
      currentContainer.style.opacity = '0';
      currentContainer.style.transition = 'none';

      try {
        const handle = playMapTransition(sourceCanvas, currentContainer, () => {
          enterMode(newRenderMode);
        }, {
          onGatherNearComplete: () => {
            currentContainer.style.transition = 'opacity 0.3s ease-in';
            currentContainer.style.opacity = '1';
          },
        });
        transitionRef.current = handle;
        await handle.promise;
      } catch {
        enterMode(newRenderMode);
      } finally {
        transitionRef.current = null;
        currentContainer.style.opacity = '1';
        currentContainer.style.transition = '';
        setTransitioning(false);
      }
    } else {
      // 无 Canvas 可采样，直接切换
      enterMode(newRenderMode);
    }
  }, [enterMode, renderMode, transitioning]);

  // WebGL 不可用 / 3D 初始化失败时回退到 2D（绝不 window.location.reload）
  const handleWebGLFallback = useCallback(() => {
    setFallbackNotice(true);
    setRenderMode('2d');
    if (!mapReady) {
      setLoading(true);
      setError(null);
    }
  }, [mapReady]);

  // 方向键在 2D / 3D 之间切换（WAI-ARIA tabs 键盘交互）
  const handleTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>, current: RenderMode) => {
    const order: RenderMode[] = ['3d', '2d'];
    const index = order.indexOf(current);
    let next: RenderMode | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = order[(index + 1) % order.length];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = order[(index - 1 + order.length) % order.length];
    else if (event.key === 'Home') next = order[0];
    else if (event.key === 'End') next = order[order.length - 1];
    if (!next) return;
    event.preventDefault();
    void handleRenderModeSwitch(next);
    (next === '3d' ? tab3dRef : tab2dRef).current?.focus();
  }, [handleRenderModeSwitch]);

  // 重试地图：只重建 2D 地图，不刷新整页。
  const retryMap = useCallback(() => {
    setError(null);
    setLoading(true);
    setAttempt((value) => value + 1);
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const instance = chartInstance.current;
    if (!instance) return;
    const width = chartRef.current?.clientWidth ?? 0;
    const height = chartRef.current?.clientHeight ?? 0;
    // geoRoam 的 origin 是画布像素坐标，缩放围绕视口中心而不是左上角。
    instance.dispatchAction({
      type: 'geoRoam',
      componentType: 'geo',
      zoom: factor,
      originX: width / 2,
      originY: height / 2,
    });
  }, []);

  const resetView = useCallback(() => {
    const instance = chartInstance.current;
    if (!instance) return;
    // notMerge 重建 geo 组件，回到默认 zoom / 中心；选中状态仍在 option 里。
    instance.setOption(buildOption(), { notMerge: true });
  }, [buildOption]);

  const tab2dId = `${uid}-tab-2d`;
  const tab3dId = `${uid}-tab-3d`;
  const panel2dId = `${uid}-panel-2d`;
  const panel3dId = `${uid}-panel-3d`;
  const mapHeight = 'h-[clamp(280px,60vw,520px)]';

  const tabClass = (active: boolean) =>
    `min-h-11 min-w-11 rounded-[2px] px-3 py-2 font-mono text-[11px] uppercase tracking-[0.14em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
      active
        ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
        : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
    }`;

  const controlClass =
    'min-h-11 rounded-[3px] border border-[var(--sf-line-control)] px-3 py-1.5 font-mono text-[11px] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';

  return (
    <div className="relative min-w-0">
      {/* 切换 / 缩放 / 图例 */}
      <div className="mb-3 flex flex-wrap items-center gap-2 sm:gap-3">
        {/* 2D/3D 切换 */}
        <div className="flex rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-0.5" role="group" aria-label="渲染模式">
          <div role="tablist" aria-label="地图模式切换" className="flex">
            <button
              ref={tab3dRef}
              type="button"
              role="tab"
              id={tab3dId}
              aria-controls={panel3dId}
              aria-selected={renderMode === '3d'}
              tabIndex={renderMode === '3d' ? 0 : -1}
              onKeyDown={(event) => handleTabKeyDown(event, '3d')}
              onClick={() => handleRenderModeSwitch('3d')}
              className={tabClass(renderMode === '3d')}
            >
              3D
            </button>
            <button
              ref={tab2dRef}
              type="button"
              role="tab"
              id={tab2dId}
              aria-controls={panel2dId}
              aria-selected={renderMode === '2d'}
              tabIndex={renderMode === '2d' ? 0 : -1}
              onKeyDown={(event) => handleTabKeyDown(event, '2d')}
              onClick={() => handleRenderModeSwitch('2d')}
              className={tabClass(renderMode === '2d')}
            >
              2D
            </button>
          </div>
        </div>

        {renderMode === '2d' && mapReady && !loading && !error ? (
          <div className="flex items-center gap-1" role="group" aria-label="地图缩放">
            <button type="button" onClick={() => zoomBy(ZOOM_STEP)} className={controlClass}>
              放大
            </button>
            <button type="button" onClick={() => zoomBy(1 / ZOOM_STEP)} className={controlClass}>
              缩小
            </button>
            <button type="button" onClick={resetView} className={controlClass}>
              复位
            </button>
          </div>
        ) : null}

        {/* 热度图例：与 visualMap 三档一致，颜色只用强调色透明度区分 */}
        <ul aria-label="热度图例" className="m-0 flex list-none flex-wrap items-center gap-3 p-0 sm:ml-auto">
          {(['low', 'medium', 'high'] as const).map((level) => (
            <li key={level} className="flex items-center gap-1.5 font-mono text-[10px] text-[var(--sf-ink-3)]">
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 rounded-[1px] bg-[var(--sf-accent)] ${
                  level === 'low' ? 'opacity-30' : level === 'medium' ? 'opacity-60' : 'opacity-100'
                }`}
              />
              {GEO_LEVEL_LABELS[level]}
            </li>
          ))}
        </ul>
      </div>

      {fallbackNotice ? (
        <p role="status" className="mb-3 text-xs text-[var(--sf-ink-2)]">
          当前环境无法显示 3D 地球，已切换回 2D 地图。
        </p>
      ) : null}

      {/* 3D 模式 */}
      {renderMode === '3d' ? (
        <div role="tabpanel" id={panel3dId} aria-labelledby={tab3dId} tabIndex={0}>
          <Suspense
            fallback={
              <div className={`flex ${mapHeight} items-center justify-center`} role="status" aria-label="3D 地球加载中">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--sf-accent)] border-t-transparent" />
                <span className="ml-3 text-sm text-[var(--sf-ink-2)]">3D 地球加载中…</span>
              </div>
            }
          >
            <Globe3D
              worldData={worldData}
              onFallback={handleWebGLFallback}
            />
          </Suspense>
        </div>
      ) : null}

      {/* 2D 模式 */}
      {renderMode === '2d' ? (
        <div role="tabpanel" id={panel2dId} aria-labelledby={tab2dId} tabIndex={0}>
          {loading ? (
            <div className={`flex ${mapHeight} items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]`} role="status" aria-label="地图加载中">
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--sf-accent)] border-t-transparent" />
              <span className="ml-3 text-sm text-[var(--sf-ink-2)]">地图数据加载中…</span>
            </div>
          ) : error ? (
            <div className={`flex ${mapHeight} flex-col items-center justify-center gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]`} role="alert">
              <span className="text-sm text-[var(--sf-ink-2)]">{error}</span>
              <button type="button" onClick={retryMap} className={controlClass}>
                重试地图
              </button>
            </div>
          ) : (
            <div className="overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]">
              <div
                ref={chartRef}
                className={`${mapHeight} w-full`}
                role="img"
                aria-label="国际访客地理分布地图"
              />
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export default memo(DualModeGeoMap);
