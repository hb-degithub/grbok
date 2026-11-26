import React, { useState, useEffect, useRef, useCallback, memo, lazy, Suspense } from 'react';
import { echarts, registerWorldMap, type EChartsInstance } from '../../lib/echarts-map';
import { playMapTransition } from '../../lib/map-particles';
import type { EChartsOption } from 'echarts';
import { GEO_LEVEL_LABELS, isGeoLevel, type GeoMapDatum } from '../../lib/services/statsService';

// 懒加载 3D 地球组件（Three.js ~600KB，避免阻塞首屏）
const Globe3D = lazy(() => import('./Globe3D'));

/**
 * 双模式访客地理分布地图
 * - 2D 模式：ECharts 平面地图（世界）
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
 */

interface DualModeGeoMapProps {
  /** 国际数据：ISO numeric code → 公开热度等级（weight 仅用于色阶） */
  worldData: Record<string, GeoMapDatum>;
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

function DualModeGeoMap({ worldData }: DualModeGeoMapProps) {
  // 默认用 2D：3D 球体要额外拉 three-vendor（≈192KB）并产生主线程长任务，
  // 而 2D 已经能表达同样的地理分布。用户仍可一键切到 3D，功能不减。
  const [renderMode, setRenderMode] = useState<RenderMode>('2d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<EChartsInstance | null>(null);

  // 初始化：注册地图数据（仅 2D 模式需要）
  useEffect(() => {
    if (renderMode !== '2d') {
      setLoading(false);
      return;
    }

    let cancelled = false;

    async function init() {
      try {
        await registerWorldMap();
        if (!cancelled) {
          setLoading(false);
        }
      } catch (err) {
        console.error('Map registration failed:', err);
        if (!cancelled) {
          setError('地图数据加载失败，请刷新重试');
          setLoading(false);
        }
      }
    }

    init();
    return () => { cancelled = true; };
  }, [renderMode]);

  // 初始化 ECharts 实例（仅 2D 模式）
  useEffect(() => {
    if (renderMode !== '2d' || loading || error || !chartRef.current) return;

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

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      instance.dispose();
      chartInstance.current = null;
    };
  }, [loading, error, renderMode]);

  // 构建 ECharts 配置
  const buildOption = useCallback((): EChartsOption => {
    // value 使用固定等级权重（1/2/3），仅供 visualMap 取色，不代表浏览量。
    const seriesData = Object.entries(worldData).map(([id, data]) => ({
      name: data.name,
      value: data.weight,
      level: data.level,
      regionId: id,
    }));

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
          // 公开等级：只给档位文案，绝不显示浏览量或独立访客。
          if (!isGeoLevel(level)) return `<b>${esc(name)}</b><br/>暂无数据`;
          return `<b>${esc(name)}</b><br/>热度：${GEO_LEVEL_LABELS[level]}`
            + '<br/><span style="opacity:.65">公开热度等级，不含精确访问量</span>';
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
        zoom: 1.2,
        scaleLimit: { min: 0.8, max: 8 },
        label: {
          show: false,
          fontSize: 9,
          color: ink2,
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
      animationDurationUpdate: 600,
      animationEasingUpdate: 'cubicInOut',
    };
  }, [worldData]);

  // 数据更新时保留用户缩放/平移
  useEffect(() => {
    if (renderMode !== '2d' || !chartInstance.current || loading || error) return;
    const option = buildOption();
    chartInstance.current.setOption(option, { notMerge: false });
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

  // 渲染模式切换（带粒子过渡动画）
  const handleRenderModeSwitch = useCallback(async (newRenderMode: RenderMode) => {
    if (newRenderMode === renderMode || transitioning) return;

    // 找到当前渲染的容器元素用于粒子采样
    const currentContainer = chartRef.current?.closest('.relative') as HTMLElement;
    const sourceCanvas = currentContainer?.querySelector('canvas');

    if (sourceCanvas && currentContainer) {
      // 有 Canvas 可采样，使用粒子过渡动画
      setTransitioning(true);
      currentContainer.style.opacity = '0';
      currentContainer.style.transition = 'none';

      try {
        const handle = playMapTransition(sourceCanvas, currentContainer, () => {
          setRenderMode(newRenderMode);
          if (newRenderMode === '2d') {
            setLoading(true);
            setError(null);
          }
        }, {
          onGatherNearComplete: () => {
            currentContainer.style.transition = 'opacity 0.3s ease-in';
            currentContainer.style.opacity = '1';
          },
        });
        transitionRef.current = handle;
        await handle.promise;
      } catch {
        setRenderMode(newRenderMode);
        if (newRenderMode === '2d') {
          setLoading(true);
          setError(null);
        }
      } finally {
        transitionRef.current = null;
        currentContainer.style.opacity = '1';
        currentContainer.style.transition = '';
        setTransitioning(false);
      }
    } else {
      // 无 Canvas 可采样，直接切换
      setRenderMode(newRenderMode);
      if (newRenderMode === '2d') {
        setLoading(true);
        setError(null);
      }
    }
  }, [renderMode, transitioning]);

  // WebGL 不可用时回退到 2D
  const handleWebGLFallback = useCallback(() => {
    setRenderMode('2d');
    setLoading(true);
    setError(null);
  }, []);

  // 加载状态（仅 2D 模式）
  if (renderMode === '2d' && loading) {
    return (
      <div className="flex h-[480px] items-center justify-center" role="status" aria-label="地图加载中">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--sf-accent)] border-t-transparent" />
        <span className="ml-3 text-sm text-[var(--sf-ink-2)]">地图数据加载中…</span>
      </div>
    );
  }

  // 错误状态（仅 2D 模式）
  if (renderMode === '2d' && error) {
    return (
      <div className="flex h-[480px] flex-col items-center justify-center gap-3" role="alert">
        <span className="text-sm text-[var(--sf-ink-2)]">{error}</span>
        <button
          onClick={() => window.location.reload()}
          className="min-h-11 rounded-[3px] border border-[var(--sf-accent)] bg-[var(--sf-accent)] px-4 py-2 text-sm text-[var(--sf-on-accent)] transition-colors hover:bg-[var(--sf-accent-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
        >
          重新加载
        </button>
      </div>
    );
  }

  return (
    <div className="relative min-w-0">
      {/* 切换按钮组 */}
      <div className="mb-3 flex flex-wrap items-center gap-2 sm:gap-3" role="tablist" aria-label="地图模式切换">
        {/* 2D/3D 切换 */}
        <div className="flex rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-0.5" role="group" aria-label="渲染模式">
          <button
            role="tab"
            aria-selected={renderMode === '3d'}
            onClick={() => handleRenderModeSwitch('3d')}
            className={`min-h-11 min-w-11 rounded-[2px] px-3 py-2 font-mono text-[11px] uppercase tracking-[0.14em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
              renderMode === '3d'
                ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
                : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
            }`}
          >
            3D
          </button>
          <button
            role="tab"
            aria-selected={renderMode === '2d'}
            onClick={() => handleRenderModeSwitch('2d')}
            className={`min-h-11 min-w-11 rounded-[2px] px-3 py-2 font-mono text-[11px] uppercase tracking-[0.14em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
              renderMode === '2d'
                ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
                : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
            }`}
          >
            2D
          </button>
        </div>

      </div>

      {/* 3D 模式 */}
      {renderMode === '3d' && (
        <Suspense
          fallback={
            <div className="flex h-[480px] items-center justify-center" role="status" aria-label="3D 地球加载中">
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
      )}

      {/* 2D 模式 */}
      {renderMode === '2d' && (
        <>
          <div className="overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]">
            <div
              ref={chartRef}
              className="h-[480px] w-full"
              role="img"
              aria-label="国际访客地理分布地图"
            />
          </div>

        </>
      )}
    </div>
  );
}

export default memo(DualModeGeoMap);
