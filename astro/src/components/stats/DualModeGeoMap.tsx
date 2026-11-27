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
import { echarts, registerWorldMap, WORLD_MAP_STANDARD_META, type EChartsInstance } from '../../lib/echarts-map';
import { chartTokens, isReducedMotion, watchTheme, withAlpha } from '../../lib/echarts-core';
import { playMapTransition } from '../../lib/map-particles';
import type { EChartsOption } from 'echarts';
import { ALPHA2_TO_ZH_NAME } from '../../lib/geoConstants';
import { GEO_LEVEL_LABELS, isGeoLevel, type GeoMapDatum } from '../../lib/services/statsService';
import ChartErrorBoundary from './ChartErrorBoundary';

// 懒加载 3D 地球组件（Three.js ~600KB，避免阻塞首屏）
const Globe3D = lazy(() => import('./Globe3D'));

/**
 * 双模式访客地理分布地图
 * - 2D 模式：ECharts 平面地图（真实 world-zh.json，标准边界 + CN 合并）
 * - 3D 模式：Three.js 粒子地球（世界）
 *
 * 技术：ECharts 地图渲染 + Three.js 粒子地球 + D3 辅助动画过渡
 *
 * 配色：ECharts 画布无法直接解析 CSS 变量，因此统一走 `echarts-core` 的
 * `chartTokens()`（含浅色主题回退值），并用 `watchTheme()` 在主题令牌真的变化时
 * 重画；画布颜色不能只算一次，否则切主题后地图仍是旧色。
 *
 * 2026-11 公开地理改为「低 / 中 / 高」三档热度：色阶用等级映射的固定权重
 * 1 / 2 / 3（不是浏览量），tooltip 只显示「热度：低 / 中 / 高」，不出现精确数字。
 *
 * 交互契约（设计 §4.2）：
 * - `selectedCountry` / `onSelect` 与国家排行共享同一个选中状态；
 * - 点击地图区域、点击排行、键盘操作都能联动；运行期选中用
 *   `geoSelect` / `geoUnSelect` 动作同步（原因见 `buildOption` 注释）；
 * - 提供缩放 / 缩小 / 复位与固定三档热度图例；数据或选中变化走 merge，
 *   不重置用户缩放；
 * - 2D 与 3D 是真正的 tab / tabpanel：`aria-controls` 只指向当前存在的面板，
 *   方向键切换后焦点跟随选中项；切换动画可取消且有超时兜底，不会卡死；
 * - 3D 懒加载 import 被拒绝或 3D 渲染失败时回到 2D（错误边界 + onFallback），
 *   不整页刷新；再次成功挂载 3D 后清除回退提示；
 * - 3D 容器高度与 2D 地图一致（同一 clamp），`prefers-reduced-motion` 下关闭动画。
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

/** 世界地图默认视野：复位按钮与 tooltip 都引用它，避免出现两套魔法数字。 */
const DEFAULT_GEO_ZOOM = 1.2;
const ZOOM_STEP = 1.4;
/**
 * 粒子过渡的硬超时。动画自身约 1.2s，超时只是兜底：即使 requestAnimationFrame
 * 被节流 / 抛错，切换按钮也不会永远停在"进行中"而拒绝后续点击。
 */
const TRANSITION_TIMEOUT_MS = 2200;

/**
 * 世界地图中文名 → ISO alpha-2。HK / TW / MO 在 geoConstants 里也映射到「中国」，
 * 这里保证反查结果始终是 CN（接口、排行、地图共用同一合并规则）。
 */
const NAME_TO_COUNTRY: Record<string, string> = {};
for (const [key, name] of Object.entries(ALPHA2_TO_ZH_NAME)) {
  if (!NAME_TO_COUNTRY[name] || key === 'CN') NAME_TO_COUNTRY[name] = key;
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

/**
 * 通过 ECharts 动作同步 geo 选中状态。
 *
 * 动作 handler 用 `ecModel.eachComponent({ mainType: 'geo', query: payload })`
 * 找组件，而查询只认 `geoIndex` / `geoId` / `geoName`；`name` 只是要选中的
 * 区域名。显式带 `geoIndex: 0` 把动作锁定到本组件，避免页面上出现多个 geo 时
 * 一次动作命中全部实例。
 *
 * ECharts 6.1 实测（jsdom + SVG renderer）：`geoSelect` 更新 selectedMap、
 * single 模式自动清掉上一次选中；`geoUnSelect` 清空；而运行期 merge 的
 * `regions[].selected` 不会改动已建立的 selectedMap。
 */
function dispatchGeoSelection(
  instance: EChartsInstance,
  previous: string | null,
  next: string | null,
) {
  if (previous === next) return;
  if (previous) {
    instance.dispatchAction({ type: 'geoUnSelect', name: previous, geoIndex: 0 });
  }
  if (next) {
    instance.dispatchAction({ type: 'geoSelect', name: next, geoIndex: 0 });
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
  const rootRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<EChartsInstance | null>(null);
  const uid = useId();
  const tab2dRef = useRef<HTMLButtonElement>(null);
  const tab3dRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<RenderMode | null>(null);
  // 新实例 / 复位后需要一次 resync（zoom + regions[].selected 的初始语义）。
  const viewSyncedRef = useRef(false);
  // 已经同步到 ECharts selectedMap 的区域名；用于计算"上一次选择"。
  const appliedSelectionRef = useRef<string | null>(null);
  const transitionRef = useRef<{ destroy: () => void } | null>(null);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transitionTokenRef = useRef(0);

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

  /**
   * 构建 ECharts 配置。
   *
   * 关于选中高亮（ECharts 6.1 的真实语义）：
   * - `geo.selectedMode` 必须显式设为 `'single'`，否则 select 状态与点击都不生效；
   * - `geo.regions[].selected` 只在 GeoModel 首次建立时写进内部的
   *   `option.selectedMap`（`GeoModel.optionUpdated` 仅在 selectedMap 不存在时赋值）；
   *   之后 merge 进来的 regions[].selected 会被缓存忽略，所以它**只作初始/复位语义**；
   * - 运行期的受控选中变化必须 `dispatchAction('geoSelect' / 'geoUnSelect')`（见上方
   *   `dispatchGeoSelection`），否则排行选中了、地图高亮却不跟着走。
   *
   * `resync=true` 只用于首次渲染与"复位"（notMerge 重建）：写入 zoom 与
   * regions[].selected，让视图和 selectedMap 同时回到确定状态；普通数据 / 选中
   * 变化用 merge，因此不会把用户缩放、平移重置掉。
   */
  const buildOption = useCallback((resync: boolean): EChartsOption => {
    // value 使用固定等级权重（1/2/3），仅供 visualMap 取色，不代表浏览量。
    const seriesData = Object.entries(worldData).map(([id, data]) => ({
      name: data.name,
      value: data.weight,
      level: data.level,
      regionId: id,
      country: data.country ?? NAME_TO_COUNTRY[data.name],
    }));

    const reduced = isReducedMotion();
    const tokens = chartTokens();

    // 三档热度的固定颜色：权重越接近强调色越热，中性灰阶表示无数据。
    const levelColor = (weight: number) => mixHex(tokens.accent, tokens.surface, weight);

    return {
      animation: !reduced,
      animationDurationUpdate: reduced ? 0 : 600,
      animationEasingUpdate: 'cubicInOut',
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: tokens.surface,
        borderColor: tokens.lineStrong,
        borderWidth: 1,
        padding: [8, 12],
        extraCssText: 'box-shadow: none; border-radius: 3px;',
        textStyle: { color: tokens.ink, fontSize: 12, lineHeight: 18 },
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
      // show: false 只保留取色映射，视觉图例统一由工具栏顶部 <ul aria-label="热度图例"> 单源呈现。
      visualMap: {
        show: false,
        type: 'piecewise',
        pieces: [
          { value: 1, label: '低', color: levelColor(0.7) },
          { value: 2, label: '中', color: levelColor(0.4) },
          { value: 3, label: '高', color: levelColor(0.08) },
        ],
        textStyle: { color: tokens.ink3, fontSize: 12 },
        left: 16,
        bottom: 16,
        itemWidth: 12,
        itemHeight: 12,
        calculable: false,
      },
      geo: {
        map: 'world',
        roam: true,
        layoutCenter: ['50%', '52%'],
        layoutSize: '104%',
        // 单选：ECharts 负责点击/动作时的互斥，select 样式见下。
        selectedMode: 'single',
        scaleLimit: { min: 0.8, max: 8 },
        ...(resync
          ? {
              zoom: DEFAULT_GEO_ZOOM,
              // 初始 / 复位时把选中写进 option，建立 GeoModel 的 selectedMap；
              // 后续选中变化改用动作，不再依赖这里（ECharts 会缓存 selectedMap）。
              regions: seriesData.map((datum) => ({
                name: datum.name,
                selected: Boolean(selectedName) && datum.name === selectedName,
              })),
            }
          : {}),
        label: {
          show: false,
          fontSize: 12,
          color: tokens.ink2,
        },
        select: {
          itemStyle: {
            areaColor: withAlpha(tokens.accent, 0.32),
            borderColor: tokens.accent,
            borderWidth: 1.5,
          },
          label: { show: false },
        },
        itemStyle: {
          areaColor: tokens.lineSoft,
          borderColor: tokens.lineStrong,
          borderWidth: 0.6,
        },
        emphasis: {
          itemStyle: {
            areaColor: withAlpha(tokens.accent, 0.18),
            borderColor: tokens.accent,
            borderWidth: 1.5,
          },
          label: { show: false },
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
    // 新实例还没有任何视图状态：下一次绘制必须 resync。
    viewSyncedRef.current = false;
    appliedSelectionRef.current = null;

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
      const datum = Object.values(worldDataRef.current).find((item) => item.name === name);
      const current = chartInstance.current;
      // ECharts 在 selectedMode 开启时会自己 toggle：再次点击已选区域会让它取消选中，
      // 而地图点击的产品语义是「选中该地区」。这里按结果校正，保证与排行一致。
      if (!datum) {
        // 没有热度数据的区域：ECharts 可能已把它选中，恢复成受控选中。
        if (current) {
          dispatchGeoSelection(current, name, appliedSelectionRef.current);
        }
        return;
      }
      const countryKey = datum.country ?? NAME_TO_COUNTRY[name];
      if (!countryKey) return;
      selectRef.current(countryKey);
      if (current) {
        current.dispatchAction({ type: 'geoSelect', name, geoIndex: 0 });
        appliedSelectionRef.current = name;
      }
    };
    instance.on('click', handleClick);

    // 主题令牌变化才重画；merge 不重建 geo，保留缩放 / 平移与已选状态。
    const unwatchTheme = watchTheme(() => {
      const current = chartInstance.current;
      if (!current) return;
      try {
        current.setOption(buildRef.current(false), { notMerge: false });
      } catch {
        // 主题刷新失败时保留上一帧，不把地图清空。
      }
    });

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      unwatchTheme?.();
      instance.off('click', handleClick);
      instance.dispose();
      chartInstance.current = null;
    };
  }, [loading, error, mapReady, renderMode]);

  // 数据 / 选中状态变化时重画；merge 保留用户的缩放与平移。
  // 只有"新实例 / 复位后"的第一次绘制会带 zoom 与 regions[].selected。
  useEffect(() => {
    const instance = chartInstance.current;
    if (!instance || renderMode !== '2d' || loading || error || !mapReady) return;
    const resync = !viewSyncedRef.current;
    instance.setOption(buildOption(resync), { notMerge: resync });
    if (resync) {
      viewSyncedRef.current = true;
      appliedSelectionRef.current = selectedName;
    }
  }, [buildOption, loading, error, mapReady, renderMode, selectedName]);

  // 受控选中变化：用动作同步 ECharts 的 selectedMap（regions[].selected 会被缓存忽略）。
  useEffect(() => {
    const instance = chartInstance.current;
    if (!instance || renderMode !== '2d' || loading || error) return;
    dispatchGeoSelection(instance, appliedSelectionRef.current, selectedName);
    appliedSelectionRef.current = selectedName;
  }, [selectedName, renderMode, loading, error, mapReady]);

  // 面板切换后焦点跟随选中项：aria-selected 与实际焦点保持一致（roving tabindex）。
  useEffect(() => {
    if (pendingFocusRef.current !== renderMode) return;
    pendingFocusRef.current = null;
    (renderMode === '3d' ? tab3dRef : tab2dRef).current?.focus();
  }, [renderMode]);

  // 卸载时清理残留的粒子过渡与计时器，避免 await 永久挂起 / 后置 setState。
  const disposeTransition = useCallback(() => {
    if (transitionTimerRef.current !== null) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    transitionRef.current?.destroy();
    transitionRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      transitionTokenRef.current += 1;
      disposeTransition();
    };
  }, [disposeTransition]);

  const enterMode = useCallback((newRenderMode: RenderMode) => {
    setRenderMode(newRenderMode);
    if (newRenderMode === '2d' && !mapReady) {
      setLoading(true);
      setError(null);
    }
  }, [mapReady]);

  /**
   * 切换 2D / 3D。
   *
   * 选中状态先同步落定（aria-selected 与焦点立即正确），粒子过渡只是装饰：
   * - 可取消：新的切换会 destroy 旧动画并作废旧 token；
   * - 有超时兜底：动画挂起时也会清理覆盖层，不会让按钮永久失效；
   * - 不把根节点设成透明：只在根节点上叠加 pointer-events:none 的粒子画布。
   */
  const switchMode = useCallback((next: RenderMode) => {
    if (next === renderMode) {
      pendingFocusRef.current = null;
      (next === '3d' ? tab3dRef : tab2dRef).current?.focus();
      return;
    }

    // 先取消上一次可能仍在跑的过渡（否则连续点击会让两个动画互相覆盖）。
    transitionTokenRef.current += 1;
    disposeTransition();

    const canvas = renderMode === '2d' ? chartRef.current?.querySelector('canvas') ?? null : null;
    const root = rootRef.current;
    enterMode(next);

    if (isReducedMotion() || !canvas || !root || typeof requestAnimationFrame !== 'function') return;

    const token = transitionTokenRef.current;
    const finish = () => {
      if (token !== transitionTokenRef.current) return;
      transitionTokenRef.current += 1;
      disposeTransition();
    };
    try {
      const handle = playMapTransition(canvas, root, () => {});
      transitionRef.current = handle;
      transitionTimerRef.current = setTimeout(finish, TRANSITION_TIMEOUT_MS);
      handle.promise.then(finish, finish);
    } catch {
      disposeTransition();
    }
  }, [disposeTransition, enterMode, renderMode]);

  const cancelTransition = useCallback(() => {
    transitionTokenRef.current += 1;
    disposeTransition();
  }, [disposeTransition]);

  // WebGL 不可用 / 3D 初始化失败 / 3D chunk 加载失败：回到 2D，绝不 window.location.reload。
  const handle3DFailure = useCallback(() => {
    cancelTransition();
    setFallbackNotice(true);
    enterMode('2d');
  }, [cancelTransition, enterMode]);

  // 3D 真正初始化成功后才清掉回退提示（切回 3D 成功 = 提示消失）。
  const handle3DReady = useCallback(() => {
    setFallbackNotice(false);
  }, []);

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
    pendingFocusRef.current = next;
    switchMode(next);
  }, [switchMode]);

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
    // notMerge 重建 geo 组件，回到默认 zoom / 中心；选中状态按 resync 语义重放。
    instance.setOption(buildOption(true), { notMerge: true });
    viewSyncedRef.current = true;
    appliedSelectionRef.current = selectedName;
  }, [buildOption, selectedName]);

  const tab2dId = `${uid}-tab-2d`;
  const tab3dId = `${uid}-tab-3d`;
  const panel2dId = `${uid}-panel-2d`;
  const panel3dId = `${uid}-panel-3d`;
  const mapHeight = 'h-[clamp(260px,42vw,400px)]';

  const tabClass = (active: boolean) =>
    `inline-flex h-9 sm:h-8 min-w-[2.5rem] items-center justify-center rounded-[2px] px-3 font-mono text-xs uppercase tracking-[0.12em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
      active
        ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
        : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
    }`;

  const controlClass =
    'inline-flex h-9 sm:h-8 items-center justify-center rounded-[3px] border border-[var(--sf-line-control)] px-3 font-mono text-xs text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';

  const zoomBtnClass =
    'inline-flex h-9 sm:h-8 items-center justify-center px-2.5 font-mono text-xs text-[var(--sf-ink-2)] transition-colors hover:bg-[var(--sf-canvas)] hover:text-[var(--sf-accent-ink)] focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--sf-accent)]';

  return (
    <div ref={rootRef} className="relative min-w-0">
      {/* 切换 / 缩放 / 图例 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* 2D/3D 切换 */}
          <div className="inline-flex rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-0.5" role="group" aria-label="渲染模式">
            <div role="tablist" aria-label="地图模式切换" className="flex">
              <button
                ref={tab3dRef}
                type="button"
                role="tab"
                id={tab3dId}
                // aria-controls 只指向真实存在的面板：未激活的 tab 不引用不存在的 id。
                aria-controls={renderMode === '3d' ? panel3dId : undefined}
                aria-selected={renderMode === '3d'}
                tabIndex={renderMode === '3d' ? 0 : -1}
                onKeyDown={(event) => handleTabKeyDown(event, '3d')}
                onClick={() => switchMode('3d')}
                className={tabClass(renderMode === '3d')}
              >
                3D
              </button>
              <button
                ref={tab2dRef}
                type="button"
                role="tab"
                id={tab2dId}
                aria-controls={renderMode === '2d' ? panel2dId : undefined}
                aria-selected={renderMode === '2d'}
                tabIndex={renderMode === '2d' ? 0 : -1}
                onKeyDown={(event) => handleTabKeyDown(event, '2d')}
                onClick={() => switchMode('2d')}
                className={tabClass(renderMode === '2d')}
              >
                2D
              </button>
            </div>
          </div>

          {renderMode === '2d' && mapReady && !loading && !error ? (
            <div
              className="inline-flex divide-x divide-[var(--sf-line)] overflow-hidden rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)]"
              role="group"
              aria-label="地图缩放"
            >
              <button type="button" onClick={() => zoomBy(ZOOM_STEP)} className={zoomBtnClass}>
                放大
              </button>
              <button type="button" onClick={() => zoomBy(1 / ZOOM_STEP)} className={zoomBtnClass}>
                缩小
              </button>
              <button type="button" onClick={resetView} className={zoomBtnClass}>
                复位
              </button>
            </div>
          ) : null}
        </div>

        {/* 热度图例：与 visualMap 三档一致，颜色只用强调色透明度区分 */}
        <ul aria-label="热度图例" className="m-0 flex shrink-0 list-none flex-wrap items-center gap-3 p-0">
          {(['low', 'medium', 'high'] as const).map((level) => (
            <li key={level} className="flex items-center gap-1.5 font-mono text-xs text-[var(--sf-ink-3)]">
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
          3D 地球暂时无法显示，已切换回 2D 地图。
        </p>
      ) : null}

      {/* 3D 模式：懒加载 chunk 用错误边界兜住 import reject / 渲染异常，失败自动回 2D */}
      {renderMode === '3d' ? (
        <div role="tabpanel" id={panel3dId} aria-labelledby={tab3dId} tabIndex={0}>
          <ChartErrorBoundary onError={handle3DFailure} resetKey={renderMode}>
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
                onFallback={handle3DFailure}
                onReady={handle3DReady}
              />
            </Suspense>
          </ChartErrorBoundary>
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

      <p className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs leading-relaxed text-[var(--sf-ink-3)]">
        <span>{WORLD_MAP_STANDARD_META.basis}</span>
        {WORLD_MAP_STANDARD_META.approvalNo ? (
          <span className="shrink-0 font-mono">审图号：{WORLD_MAP_STANDARD_META.approvalNo}</span>
        ) : null}
      </p>
    </div>
  );
}

export default memo(DualModeGeoMap);
