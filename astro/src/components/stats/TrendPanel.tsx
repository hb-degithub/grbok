import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  UNKNOWN_VALUE,
  analyticsErrorText,
  formatBucketLabel,
  formatNumber,
} from '../../lib/analytics/format';
import type { AnalyticsError, AnalyticsSeriesPoint } from '../../lib/analytics/types';
import type { EChartsOption } from 'echarts';

/**
 * 观测站趋势面板（设计 §4.3 / §9.1）。
 *
 * 诚实性优先于“好看的图”：
 * - 0 浏览日是真实数据，保留为 0；
 * - 水位内缺失的日结日绝不补 0：表格标记「缺日结数据」，折线用 `null` 断开；
 * - 任一周期（含今天）未日结时不绘制上一周期虚线，也不给差值，统一
 *   「暂无可比历史」并解释原因；
 * - ECharts 只是渐进增强：进入视口后才动态 import，SSR 不初始化实例；
 *   渲染失败或数据失败都保留等价数据表，重试只回调 `onRetry`，不刷新页面；
 * - 主题切换重建一次 option（画布颜色在创建时从 `--sf-*` 取值），
 *   `prefers-reduced-motion` 下关闭动画。
 */

export interface TrendPanelProps {
  series: AnalyticsSeriesPoint[];
  compareSeries?: AnalyticsSeriesPoint[] | null;
  loading?: boolean;
  error?: AnalyticsError | string | null;
  onRetry?: () => void;
}

type ChartState = 'idle' | 'loading' | 'ready' | 'error';
type ChartCore = typeof import('../../lib/echarts-core');

interface TrendRow {
  bucket: string;
  pageViews: number | null;
  visitorDays: number | null;
  complete: boolean;
  missing: boolean;
}

const DAILY_BUCKET = /^\d{4}-\d{2}-\d{2}$/;
const CHART_HEIGHT = 280;

// 模块级缓存：同一页面多个趋势卡只下载一次 ECharts 运行时；失败时清空允许重试。
let corePromise: Promise<ChartCore> | null = null;
function loadChartCore(): Promise<ChartCore> {
  corePromise ??= import('../../lib/echarts-core').catch((error: unknown) => {
    corePromise = null;
    throw error;
  });
  return corePromise;
}

function addDay(bucket: string, offset: number): string {
  const base = Date.parse(`${bucket}T00:00:00Z`);
  return new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
}

function byBucket(a: AnalyticsSeriesPoint, b: AnalyticsSeriesPoint): number {
  return a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0;
}

/**
 * 行 = 当前周期的完整日序列。
 * 日粒度下把缺口日也展开成一行（数值为 null），月粒度不展开。
 */
function buildRows(series: AnalyticsSeriesPoint[]): TrendRow[] {
  const sorted = [...series].sort(byBucket);
  const points = new Map(sorted.map((entry) => [entry.bucket, entry]));
  const daily = sorted.length > 0 && sorted.every((entry) => DAILY_BUCKET.test(entry.bucket));

  if (!daily) {
    return sorted.map((entry) => ({
      bucket: entry.bucket,
      pageViews: typeof entry.pageViews === 'number' ? entry.pageViews : null,
      visitorDays: typeof entry.visitorDays === 'number' ? entry.visitorDays : null,
      complete: entry.complete !== false,
      missing: false,
    }));
  }

  const first = sorted[0]?.bucket;
  const last = sorted[sorted.length - 1]?.bucket;
  if (!first || !last) return [];

  const rows: TrendRow[] = [];
  let cursor = first;
  // 防御性上限：即使服务端返回跨年缺口，也不无线循环。
  for (let guard = 0; guard < 4000 && cursor <= last; guard += 1) {
    const entry = points.get(cursor);
    if (entry) {
      rows.push({
        bucket: cursor,
        pageViews: typeof entry.pageViews === 'number' ? entry.pageViews : null,
        visitorDays: typeof entry.visitorDays === 'number' ? entry.visitorDays : null,
        complete: entry.complete !== false,
        missing: false,
      });
    } else {
      rows.push({ bucket: cursor, pageViews: null, visitorDays: null, complete: false, missing: true });
    }
    cursor = addDay(cursor, 1);
  }
  return rows;
}

function errorTextOf(error: TrendPanelProps['error']): string {
  if (!error) return '';
  return typeof error === 'string' ? error : analyticsErrorText(error);
}

export default function TrendPanel({ series, compareSeries, loading = false, error = null, onRetry }: TrendPanelProps) {
  const rows = useMemo(() => buildRows(series), [series]);
  const comparePoints = useMemo(
    () => (compareSeries && compareSeries.length > 0 ? [...compareSeries].sort(byBucket) : null),
    [compareSeries],
  );

  const gapCount = useMemo(() => rows.filter((row) => row.missing).length, [rows]);
  const currentFinalized = rows.length > 0 && rows.every((row) => !row.missing && row.complete);
  const compareFinalized = comparePoints !== null && comparePoints.every((entry) => entry.complete !== false);
  const compareAligned = comparePoints !== null && comparePoints.length === rows.length;
  const comparisonEnabled = currentFinalized && compareFinalized && compareAligned;

  const compareReason = useMemo(() => {
    if (!comparePoints) return '没有可用的上一周期数据';
    if (gapCount > 0) return '当前周期存在缺日结日期，无法对齐上一周期';
    if (!compareAligned) return '上一周期天数与当前周期不一致';
    if (!compareFinalized) return '上一周期覆盖不完整';
    if (!currentFinalized) return '当前周期仍有未日结日期';
    return '';
  }, [comparePoints, gapCount, compareAligned, compareFinalized, currentFinalized]);

  const [core, setCore] = useState<ChartCore | null>(null);
  const [chartState, setChartState] = useState<ChartState>('idle');
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<ChartCore['initChart']>>(null);
  const coreRef = useRef<ChartCore | null>(null);
  const startedRef = useRef(false);
  const hasData = rows.length > 0;

  const startLoading = useCallback(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    setChartState('loading');
    loadChartCore()
      .then((loaded) => {
        coreRef.current = loaded;
        setCore(loaded);
      })
      .catch(() => setChartState('error'));
  }, []);

  // 进入视口后再拉取图表运行时；不支持 IntersectionObserver 时立即降级加载。
  useEffect(() => {
    if (!hasData) return;
    const host = hostRef.current;
    if (!host) return;
    if (typeof IntersectionObserver === 'undefined') {
      startLoading();
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          startLoading();
          observer.disconnect();
        }
      },
      { threshold: 0.01, rootMargin: '200px' },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [hasData, startLoading]);

  const buildOption = useCallback(
    (loaded: ChartCore): EChartsOption => {
      const tokens = loaded.chartTokens();
      const reduced = loaded.isReducedMotion();
      const labels = rows.map((row) => formatBucketLabel(row.bucket));
      const pageViews = rows.map((row) => (row.missing ? null : row.pageViews));
      const visitorDays = rows.map((row) => (row.missing ? null : row.visitorDays));
      const compareData =
        comparisonEnabled && comparePoints
          ? rows.map((row, index) => (row.missing ? null : comparePoints[index]?.pageViews ?? null))
          : [];

      const seriesEntries: EChartsOption['series'] = [
        {
          id: 'pageViews',
          name: '浏览量',
          type: 'line',
          data: pageViews,
          connectNulls: false,
          showSymbol: true,
          symbol: 'circle',
          symbolSize: 5,
          lineStyle: { color: tokens.accent, width: 2 },
          itemStyle: { color: tokens.accent },
          areaStyle: { color: loaded.withAlpha(tokens.accent, 0.12) },
          emphasis: { focus: 'series' },
        },
        {
          id: 'visitorDays',
          name: '访客·日',
          type: 'line',
          data: visitorDays,
          connectNulls: false,
          showSymbol: false,
          lineStyle: { color: tokens.ink3, width: 1.5 },
          itemStyle: { color: tokens.ink3 },
        },
      ];

      if (comparisonEnabled && comparePoints) {
        seriesEntries.push({
          id: 'previous',
          name: '上一周期',
          type: 'line',
          data: compareData,
          connectNulls: false,
          showSymbol: false,
          lineStyle: { color: tokens.lineStrong, width: 1.5, type: 'dashed' },
          itemStyle: { color: tokens.lineStrong },
        });
      }

      return {
        animation: !reduced,
        animationDuration: reduced ? 0 : 320,
        animationEasing: 'cubicOut',
        textStyle: { fontFamily: 'inherit', color: tokens.ink2 },
        grid: { left: 8, right: 12, top: 36, bottom: 8, containLabel: true },
        legend: {
          top: 0,
          right: 0,
          icon: 'roundRect',
          itemWidth: 10,
          itemHeight: 2,
          itemGap: 14,
          textStyle: { color: tokens.ink2, fontSize: 11 },
          data: ['浏览量', '访客·日', ...(comparisonEnabled ? ['上一周期'] : [])],
        },
        tooltip: {
          trigger: 'axis',
          confine: true,
          backgroundColor: tokens.surface,
          borderColor: tokens.line,
          textStyle: { color: tokens.ink, fontSize: 12 },
          axisPointer: { type: 'line', lineStyle: { color: tokens.lineStrong } },
          formatter: (params: unknown) => {
            const list = Array.isArray(params) ? params : [params];
            const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
            const row = rows[index];
            if (!row) return '';
            if (row.missing) return `${row.bucket}<br/>缺日结数据（不按 0 处理）`;
            const lines = [
              row.bucket,
              `浏览量：${formatNumber(row.pageViews)}`,
              `访客·日：${formatNumber(row.visitorDays)}`,
            ];
            if (!row.complete) lines.push('状态：尚未日结');
            if (comparisonEnabled && comparePoints?.[index]) {
              lines.push(`上一周期浏览量：${formatNumber(comparePoints[index].pageViews)}`);
            }
            return lines.join('<br/>');
          },
        },
        xAxis: {
          type: 'category',
          boundaryGap: false,
          data: labels,
          axisLine: { lineStyle: { color: tokens.line } },
          axisTick: { show: false },
          axisLabel: { color: tokens.ink3, fontSize: 10 },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          name: '次',
          nameTextStyle: { color: tokens.ink3, fontSize: 10 },
          axisLabel: { color: tokens.ink3, fontSize: 10 },
          splitLine: { lineStyle: { color: tokens.lineSoft } },
        },
        // 只在按住 Shift 时滚轮缩放：不劫持手机与触控板的页面滚动。
        dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'shift', moveOnMouseMove: false, moveOnMouseWheel: false }],
        series: seriesEntries,
      };
    },
    [rows, comparePoints, comparisonEnabled],
  );
  const buildRef = useRef(buildOption);
  buildRef.current = buildOption;

  // 初始化 / 重试图表实例。attempt 变化时先 dispose 旧实例再重建。
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!core) return;
    const host = hostRef.current;
    if (!host) return;

    let chart: ReturnType<ChartCore['initChart']> = null;
    try {
      chart = core.initChart(host);
    } catch {
      setChartState('error');
      return;
    }
    if (!chart) {
      setChartState('error');
      return;
    }

    chartRef.current = chart;
    coreRef.current = core;
    setChartState('ready');

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => chart?.resize());
      resizeObserver.observe(host);
    }

    const unwatchTheme = core.watchTheme(() => {
      const build = buildRef.current;
      if (!build) return;
      try {
        chartRef.current?.setOption(build(core), { notMerge: true });
      } catch {
        // 主题刷新失败保留当前帧，不把整块图表清空。
      }
    });

    return () => {
      resizeObserver?.disconnect();
      unwatchTheme?.();
      chart?.dispose();
      chartRef.current = null;
    };
    // attempt 用于“重试图表”，core 变化（重试/首次加载）都需要重新建实例。
  }, [core, attempt]);

  // 数据 / 主题令牌变化时重画；错误态不覆盖最后一帧，等重试或新数据。
  useEffect(() => {
    if (!core || error) return;
    const chart = chartRef.current;
    if (!chart) return;
    try {
      chart.setOption(buildOption(core), { notMerge: true });
    } catch {
      setChartState('error');
    }
  }, [core, error, buildOption]);

  const retryChart = useCallback(() => {
    startedRef.current = false;
    setCore(null);
    setChartState('loading');
    startLoading();
    setAttempt((value) => value + 1);
  }, [startLoading]);

  const resolvedError = errorTextOf(error);
  const headingId = 'trend-panel-heading';
  const busy = loading || chartState === 'loading';

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={busy}
      className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5"
    >
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id={headingId} className="text-sm font-semibold tracking-tight text-[var(--sf-ink)]">
            浏览趋势
          </h3>
          <p className="mt-1 text-xs text-[var(--sf-ink-2)]">
            按自然日排列；缺日结的日期保持断开，不补零，也不计入日均。
          </p>
        </div>
        <span className="font-mono text-[10px] tracking-[0.14em] text-[var(--sf-ink-3)]">每日 · 非累计</span>
      </div>

      {resolvedError ? (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 text-xs text-[var(--sf-ink-2)]"
        >
          <span>{resolvedError}</span>
          {onRetry ? (
            <button
              type="button"
              onClick={onRetry}
              className="rounded-[3px] border border-[var(--sf-line-control)] px-3 py-1 font-medium text-[var(--sf-ink)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
            >
              重试趋势数据
            </button>
          ) : null}
        </div>
      ) : null}

      {!hasData ? (
        loading ? (
          <div aria-hidden="true" className="space-y-3">
            <div className="skeleton w-full" style={{ height: CHART_HEIGHT }} />
            <p className="text-center text-sm text-[var(--sf-ink-3)]">正在加载趋势数据…</p>
          </div>
        ) : (
          <p className="py-10 text-center text-sm text-[var(--sf-ink-3)]">
            {resolvedError ? '数据暂不可用，可重试' : '当前范围暂无浏览数据'}
          </p>
        )
      ) : (
        <>
          <div data-chart-state={chartState} className="relative w-full" style={{ height: CHART_HEIGHT }}>
            <div
              ref={hostRef}
              role="img"
              aria-label={`浏览趋势折线图：${rows.length} 个每日数据点，等价数值见下方「访问趋势数据」表格。`}
              className="h-full w-full"
            />
            {chartState === 'idle' || chartState === 'loading' ? (
              <div className="absolute inset-0 flex items-center justify-center bg-[var(--sf-surface)]">
                <span className="skeleton h-full w-full" aria-hidden="true" />
                <span className="absolute text-xs text-[var(--sf-ink-3)]">图表将在滚动到此处后加载…</span>
              </div>
            ) : null}
            {chartState === 'error' ? (
              <div
                role="status"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[var(--sf-surface)] text-xs text-[var(--sf-ink-2)]"
              >
                <span>图表渲染失败，数据表仍可使用</span>
                <button
                  type="button"
                  onClick={retryChart}
                  className="rounded-[3px] border border-[var(--sf-line-control)] px-3 py-1 font-medium text-[var(--sf-ink)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
                >
                  重试图表
                </button>
              </div>
            ) : null}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--sf-ink-3)]">
            <span>
              共 {rows.length} 个{DAILY_BUCKET.test(rows[0]?.bucket ?? '') ? '自然日' : '月份'}，
              {gapCount > 0 ? `其中 ${gapCount} 天缺日结数据` : '无缺失日结'}
            </span>
            {comparisonEnabled ? (
              <span>上一周期为完整自然日，虚线仅作形状参照</span>
            ) : (
              <span className="flex flex-wrap items-baseline gap-2">
                <b className="font-medium text-[var(--sf-ink-2)]">暂无可比历史</b>
                <span>（{compareReason}）</span>
              </span>
            )}
          </div>

          <div
            role="region"
            aria-label="访问趋势数据表"
            tabIndex={0}
            className="mt-4 max-h-72 overflow-auto rounded-[3px] border border-[var(--sf-line-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
          >
            <table className="w-full border-collapse text-left text-xs">
              <caption className="sr-only">访问趋势数据</caption>
              <thead>
                <tr className="border-b border-[var(--sf-line)] text-[10px] uppercase tracking-[0.12em] text-[var(--sf-ink-3)]">
                  <th scope="col" className="px-3 py-2 font-medium">日期</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">浏览量</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">访客·日</th>
                  <th scope="col" className="px-3 py-2 font-medium">状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.bucket} className="border-b border-[var(--sf-line-soft)] last:border-b-0">
                    <th scope="row" className="whitespace-nowrap px-3 py-1.5 font-mono font-normal text-[var(--sf-ink-2)]">
                      {row.bucket}
                    </th>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink)]">
                      {row.missing ? UNKNOWN_VALUE : formatNumber(row.pageViews)}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink-2)]">
                      {row.missing ? UNKNOWN_VALUE : formatNumber(row.visitorDays)}
                    </td>
                    <td className="px-3 py-1.5 text-[var(--sf-ink-3)]">
                      {row.missing ? '缺日结数据' : row.complete ? '已日结' : '尚未日结'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
