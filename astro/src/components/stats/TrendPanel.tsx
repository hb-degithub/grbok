import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  COMPARE_DISABLED_TEXT,
  UNKNOWN_VALUE,
  analyticsErrorText,
  formatBucketLabel,
  formatNumber,
} from '../../lib/analytics/format';
import type {
  AnalyticsCoverage,
  AnalyticsError,
  AnalyticsSeriesPoint,
} from '../../lib/analytics/types';
import type { EChartsOption } from 'echarts';

/**
 * 观测站趋势面板（设计 §4.3 / §9.1）。
 *
 * 诚实性优先于“好看的图”：
 * - 0 浏览日是真实数据，保留为 0；
 * - 窗口内缺失的日结日绝不补 0：表格标记「缺日结数据」，折线用 `null` 断开；
 *   首末窗口边界同样合成缺日行，而不是让图表假装窗口从有数据的那天开始；
 * - 对比契约（`compareSeries` 对齐当前周期的**已完整日**）：
 *   1. `compareEnabled` 缺省开启，只有显式 `false` 才关闭；
 *   2. `coverage.missingDays` 非空即不画对比（覆盖缺口是权威事实）；
 *   3. `series` 允许包含尚未日结的今天：只取已完整日作为比较段，
 *      今天在对比线与表格里显示「—」；
 *   4. 上一周期必须与比较段等长，且按日/月 bucket 顺序严格早于比较段首日，
 *      不允许重叠，也不允许用不同粒度的 bucket 混比；
 * - ECharts 只是渐进增强：进入视口后才动态 import，SSR 不初始化实例；
 *   渲染失败或数据失败都保留等价数据表，重试只回调 `onRetry`，不刷新页面；
 * - 主题切换按「解析后的令牌是否真的变化」重建 option，
 *   `prefers-reduced-motion` 下关闭动画。
 */

export interface TrendPanelProps {
  series: AnalyticsSeriesPoint[];
  compareSeries?: AnalyticsSeriesPoint[] | null;
  /** 覆盖率元数据；`missingDays` 与窗口边界是缺日行/对比门禁的权威来源。 */
  coverage?: AnalyticsCoverage | null;
  /** 显式窗口起点（日粒度 `YYYY-MM-DD`），优先于 coverage 推导。 */
  windowStart?: string;
  /** 显式窗口终点（日粒度 `YYYY-MM-DD`），优先于 coverage 推导。 */
  windowEnd?: string;
  /** 对比开关，缺省 `true`；只有显式传 `false` 才关闭。 */
  compareEnabled?: boolean;
  loading?: boolean;
  error?: AnalyticsError | string | null;
  onRetry?: () => void;
}

type ChartState = 'idle' | 'loading' | 'ready' | 'error';
type ChartCore = typeof import('../../lib/echarts-core');
type Granularity = 'day' | 'month';

interface TrendRow {
  bucket: string;
  pageViews: number | null;
  visitorDays: number | null;
  complete: boolean;
  missing: boolean;
}

interface RowBounds {
  windowStart?: string | undefined;
  windowEnd?: string | undefined;
  missingDays: readonly string[];
}

interface ComparisonState {
  enabled: boolean;
  /**
   * 本次查询是否请求了环比。`false` 表示调用方/URL 主动关闭（compare=0）：
   * 这不是「没有可比历史」，页面必须说「环比已关闭」，否则会把用户的主动关闭
   * 误报成数据缺失。
   */
  requested: boolean;
  reason: string;
  /** 与当前比较段逐位对应的上一周期点。 */
  points: AnalyticsSeriesPoint[] | null;
  /** 当前比较段 bucket → 该段在 `points` 中的下标。 */
  indexByBucket: Map<string, number>;
}

const DAY_BUCKET = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_BUCKET = /^\d{4}-\d{2}$/;
const DAY_MS = 86_400_000;
/** 防御性上限：即使服务端返回跨年缺口，也不无线循环。 */
const MAX_DAYS = 4000;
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

function isDayBucket(bucket: string | undefined): bucket is string {
  return typeof bucket === 'string' && DAY_BUCKET.test(bucket);
}

function isMonthBucket(bucket: string | undefined): bucket is string {
  return typeof bucket === 'string' && MONTH_BUCKET.test(bucket);
}

function granularityOf(buckets: readonly string[]): Granularity {
  if (buckets.length > 0 && buckets.every(isMonthBucket)) return 'month';
  return 'day';
}

function addDay(bucket: string, offset: number): string {
  const base = Date.parse(`${bucket}T00:00:00Z`);
  return new Date(base + offset * DAY_MS).toISOString().slice(0, 10);
}

function byBucket(a: AnalyticsSeriesPoint, b: AnalyticsSeriesPoint): number {
  return a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0;
}

function isAscending(buckets: readonly string[]): boolean {
  for (let index = 1; index < buckets.length; index += 1) {
    if (buckets[index] <= buckets[index - 1]) return false;
  }
  return true;
}

function toRow(entry: AnalyticsSeriesPoint): TrendRow {
  return {
    bucket: entry.bucket,
    pageViews: typeof entry.pageViews === 'number' ? entry.pageViews : null,
    visitorDays: typeof entry.visitorDays === 'number' ? entry.visitorDays : null,
    complete: entry.complete !== false,
    missing: false,
  };
}

/**
 * 行 = 当前窗口的完整序列。
 *
 * 日粒度下：
 * - 以 `windowStart` / `windowEnd`（缺省由调用方从 coverage 推导）为窗口边界，
 *   首末边界之外的日期也展开成 `null` 行，避免把窗口“裁剪”成只剩有数据的日子；
 * - `coverage.missingDays` 里的日期强制为缺日行（即使 series 里混入了一条记录，
 *   也以覆盖元数据为准，绝不用它冒充已日结）；
 * - 中间缺口同样展开为 `null` 行。
 * 月粒度不推断缺口（服务端缺月信息不在 `missingDays` 里）。
 */
function buildRows(series: AnalyticsSeriesPoint[], bounds: RowBounds): TrendRow[] {
  const sorted = [...series].sort(byBucket);
  if (sorted.length === 0) return [];

  const granularity = granularityOf(sorted.map((entry) => entry.bucket));
  if (granularity === 'month') return sorted.map(toRow);

  const points = new Map(sorted.map((entry) => [entry.bucket, entry]));
  const missing = new Set(bounds.missingDays);
  let first = sorted[0]!.bucket;
  let last = sorted[sorted.length - 1]!.bucket;

  const start = isDayBucket(bounds.windowStart) ? bounds.windowStart : null;
  const end = isDayBucket(bounds.windowEnd) ? bounds.windowEnd : null;
  if (start && start < first) first = start;
  if (end && end > last) last = end;

  const span = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS) + 1;
  if (!Number.isFinite(span) || span <= 0 || span > MAX_DAYS) {
    // 窗口异常（跨度过大/不可解析）时退回 series 自身范围，不制造几十年的空行。
    first = sorted[0]!.bucket;
    last = sorted[sorted.length - 1]!.bucket;
  }

  const rows: TrendRow[] = [];
  let cursor = first;
  for (let guard = 0; guard < MAX_DAYS && cursor <= last; guard += 1) {
    const entry = points.get(cursor);
    if (!entry || missing.has(cursor)) {
      rows.push({ bucket: cursor, pageViews: null, visitorDays: null, complete: false, missing: true });
    } else {
      rows.push(toRow(entry));
    }
    cursor = addDay(cursor, 1);
  }
  return rows;
}

/**
 * 对比契约。返回 `enabled:false` 时同时给出人话原因（页面必须解释为什么不画）。
 *
 * 关键点：
 * - 当前比较段 = 当前周期里 `complete !== false` 的行（今天允许尚未日结）；
 * - `coverage.missingDays` 非空直接否决（覆盖缺口是服务端权威事实）；
 * - 上一周期 bucket 必须与比较段等长、同粒度、升序、末位早于比较段首日。
 */
function resolveComparison(args: {
  compareEnabled: boolean;
  coverage: AnalyticsCoverage | null | undefined;
  rows: TrendRow[];
  compareSeries: AnalyticsSeriesPoint[] | null | undefined;
  granularity: Granularity;
}): ComparisonState {
  const { compareEnabled, coverage, rows, compareSeries, granularity } = args;
  const disabled = (reason: string): ComparisonState => ({
    enabled: false,
    // 只有调用方显式关闭才把「暂无可比历史」换成「环比已关闭」。
    requested: compareEnabled,
    reason,
    points: null,
    indexByBucket: new Map(),
  });

  if (!compareEnabled) return disabled('本次查询未请求环比');
  const missingDays = coverage?.missingDays ?? [];
  if (missingDays.length > 0) return disabled('当前范围存在缺日结日期，无法对齐上一周期');
  if (rows.length === 0) return disabled('没有可用的当前周期数据');
  if (rows.some((row) => row.missing)) return disabled('当前周期存在缺日结日期，无法对齐上一周期');

  // 只允许「今天尚未日结」这种末尾未完成；中间任何未日结都不参与比较。
  const lastIndex = rows.length - 1;
  if (rows.slice(0, lastIndex).some((row) => !row.complete)) {
    return disabled('当前周期仍有未日结日期');
  }

  const comparable = rows.filter((row) => row.complete);
  // 与页面/夹具措辞一致：当前序列没有完整日可比较，而不是「上一周期没有数据」。
  if (comparable.length === 0) return disabled('当前序列没有完整日可比较');

  const sortedCompare = compareSeries ? [...compareSeries].sort(byBucket) : [];
  if (sortedCompare.length === 0) return disabled('没有可用的上一周期数据');

  const buckets = sortedCompare.map((entry) => entry.bucket);
  const sameGranularity = granularity === 'day' ? buckets.every(isDayBucket) : buckets.every(isMonthBucket);
  if (!sameGranularity) return disabled('上一周期与当前周期粒度不一致');
  if (!isAscending(buckets)) return disabled('上一周期数据顺序异常');
  if (sortedCompare.length !== comparable.length) return disabled('上一周期天数与当前周期不一致');
  if (sortedCompare.some((entry) => entry.complete === false)) return disabled('上一周期覆盖不完整');
  if (!(buckets[buckets.length - 1]! < comparable[0]!.bucket)) {
    return disabled('上一周期与当前周期时间重叠');
  }

  return {
    enabled: true,
    requested: true,
    reason: '',
    points: sortedCompare,
    indexByBucket: new Map(comparable.map((row, index) => [row.bucket, index])),
  };
}

function errorTextOf(error: TrendPanelProps['error']): string {
  if (!error) return '';
  return typeof error === 'string' ? error : analyticsErrorText(error);
}

function unitLabelOf(granularity: Granularity): string {
  return granularity === 'day' ? '自然日' : '月份';
}

function statusTextOf(row: TrendRow, granularity: Granularity): string {
  if (granularity === 'month') {
    return row.missing ? '缺月度汇总' : row.complete ? '已月结' : '尚未月结';
  }
  return row.missing ? '缺日结数据' : row.complete ? '已日结' : '尚未日结';
}

interface TooltipLine {
  text: string;
}

/**
 * tooltip 内容一律用文本节点拼装：bucket 来自服务端，绝不能作为 HTML 拼接，
 * 否则一个异常 bucket 就能变成标记注入点。
 */
function tooltipContent(lines: TooltipLine[]): string | HTMLElement {
  if (typeof document === 'undefined') return lines.map((line) => line.text).join('\n');
  const box = document.createElement('div');
  for (const line of lines) {
    const item = document.createElement('div');
    item.textContent = line.text;
    box.appendChild(item);
  }
  return box;
}

export default function TrendPanel({
  series,
  compareSeries,
  coverage = null,
  windowStart,
  windowEnd,
  compareEnabled = true,
  loading = false,
  error = null,
  onRetry,
}: TrendPanelProps) {
  const headingId = useId();

  const bounds = useMemo<RowBounds>(
    () => ({
      windowStart: windowStart ?? coverage?.windowStartDay,
      windowEnd: windowEnd ?? coverage?.windowEndDay ?? coverage?.metricEndDay,
      missingDays: coverage?.missingDays ?? [],
    }),
    [windowStart, windowEnd, coverage],
  );
  const rows = useMemo(() => buildRows(series, bounds), [series, bounds]);
  const granularity = useMemo(() => granularityOf(rows.map((row) => row.bucket)), [rows]);

  const comparison = useMemo(
    () => resolveComparison({ compareEnabled, coverage, rows, compareSeries, granularity }),
    [compareEnabled, coverage, rows, compareSeries, granularity],
  );

  const compareValueFor = useCallback(
    (row: TrendRow): number | null => {
      const index = comparison.indexByBucket.get(row.bucket);
      if (index === undefined) return null;
      return comparison.points?.[index]?.pageViews ?? null;
    },
    [comparison],
  );

  const gapCount = useMemo(() => rows.filter((row) => row.missing).length, [rows]);
  const partialDayCount = useMemo(() => rows.filter((row) => !row.missing && !row.complete).length, [rows]);
  const dayGranularity = granularity === 'day';
  const unitLabel = unitLabelOf(granularity);
  const tableCaption = `访问趋势数据（${unitLabel}）`;
  const chartLabel = `浏览趋势折线图：${rows.length} 个${unitLabel}数据点，按${dayGranularity ? '日' : '月'}粒度，等价数值见下方「访问趋势数据」表格。`;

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
      // 对比点按「当前比较段」逐位对齐；今天/缺日行留 null（不伪造数据）。
      const compareData = comparison.enabled
        ? rows.map((row) => {
            const index = comparison.indexByBucket.get(row.bucket);
            return index === undefined ? null : (comparison.points?.[index]?.pageViews ?? null);
          })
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

      if (comparison.enabled) {
        seriesEntries.push({
          id: 'previous',
          name: '上一周期',
          type: 'line',
          data: compareData,
          connectNulls: false,
          showSymbol: false,
          // 对比线用可读的 ink3 而不是低对比的 line-strong：虚线必须看得见。
          lineStyle: { color: tokens.ink3, width: 1.5, type: 'dashed' },
          itemStyle: { color: tokens.ink3 },
        });
      }

      return {
        animation: !reduced,
        animationDuration: reduced ? 0 : 320,
        animationEasing: 'cubicOut',
        textStyle: { fontFamily: tokens.mono, color: tokens.ink2 },
        grid: { left: 8, right: 12, top: 36, bottom: 8, containLabel: true },
        legend: {
          top: 0,
          right: 0,
          icon: 'roundRect',
          itemWidth: 10,
          itemHeight: 2,
          itemGap: 14,
          textStyle: { color: tokens.ink2, fontSize: 11, fontFamily: tokens.mono },
          data: ['浏览量', '访客·日', ...(comparison.enabled ? ['上一周期'] : [])],
        },
        tooltip: {
          trigger: 'axis',
          confine: true,
          backgroundColor: tokens.surface,
          borderColor: tokens.line,
          textStyle: { color: tokens.ink, fontSize: 12, fontFamily: tokens.mono },
          axisPointer: { type: 'line', lineStyle: { color: tokens.lineStrong } },
          formatter: (params: unknown) => {
            const list = Array.isArray(params) ? params : [params];
            const index = Number((list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0);
            const row = rows[index];
            if (!row) return '';
            if (row.missing) {
              return tooltipContent([
                { text: row.bucket },
                {
                  text:
                    granularity === 'day'
                      ? '缺日结数据（不按 0 处理）'
                      : '缺月度汇总（不按 0 处理）',
                },
              ]);
            }
            const lines: TooltipLine[] = [
              { text: row.bucket },
              { text: `浏览量：${formatNumber(row.pageViews)}` },
              { text: `访客·日：${formatNumber(row.visitorDays)}` },
            ];
            if (!row.complete) {
              lines.push({ text: granularity === 'day' ? '状态：尚未日结' : '状态：尚未月结' });
            }
            const compareIndex = comparison.indexByBucket.get(row.bucket);
            const comparePoint =
              compareIndex === undefined ? undefined : comparison.points?.[compareIndex];
            if (comparePoint) {
              lines.push({ text: `上一周期浏览量：${formatNumber(comparePoint.pageViews)}` });
            }
            return tooltipContent(lines);
          },
        },
        xAxis: {
          type: 'category',
          boundaryGap: false,
          data: labels,
          axisLine: { lineStyle: { color: tokens.line } },
          axisTick: { show: false },
          axisLabel: { color: tokens.ink3, fontSize: 10, fontFamily: tokens.mono },
        },
        yAxis: {
          type: 'value',
          minInterval: 1,
          name: '次',
          nameTextStyle: { color: tokens.ink3, fontSize: 10, fontFamily: tokens.mono },
          axisLabel: { color: tokens.ink3, fontSize: 10, fontFamily: tokens.mono },
          splitLine: { lineStyle: { color: tokens.lineSoft } },
        },
        // 只在按住 Shift 时滚轮缩放：不劫持手机与触控板的页面滚动。
        dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'shift', moveOnMouseMove: false, moveOnMouseWheel: false }],
        series: seriesEntries,
      };
    },
    [rows, comparison, granularity],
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
            {dayGranularity
              ? '按自然日排列；缺日结的日期保持断开，不补零，也不计入日均。'
              : '按月份汇总排列；缺月度汇总的月份保持断开，不补零。'}
          </p>
        </div>
        <span className="font-mono text-caption tracking-[0.14em] text-[var(--sf-ink-3)]">
          {dayGranularity ? '每日 · 非累计' : '每月 · 非累计'}
        </span>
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
              aria-label={chartLabel}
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

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-caption text-[var(--sf-ink-3)]">
            <span>
              共 {rows.length} 个{unitLabel}，
              {gapCount > 0
                ? dayGranularity
                  ? `其中 ${gapCount} 天缺日结数据`
                  : `其中 ${gapCount} 个月份缺月度汇总`
                : dayGranularity
                  ? '无缺失日结'
                  : '无缺失月份'}
            </span>
            {comparison.enabled ? (
              <span>
                {partialDayCount > 0
                  ? `对比仅使用完整${dayGranularity ? '自然日' : '月份'}，未日结日期不参与`
                  : `上一周期为完整${dayGranularity ? '自然日' : '月份'}，虚线仅作形状参照`}
              </span>
            ) : comparison.requested ? (
              <span className="flex flex-wrap items-baseline gap-2">
                <b className="font-medium text-[var(--sf-ink-2)]">暂无可比历史</b>
                <span>（{comparison.reason}）</span>
              </span>
            ) : (
              // 主动关闭（compare=0）与「没有历史」是两件事：不能同时出现
              // 「暂无可比历史」，否则就是把用户的主动关闭说成数据缺失。
              <span
                data-testid="trend-compare-disabled"
                className="flex flex-wrap items-baseline gap-2"
              >
                <b className="font-medium text-[var(--sf-ink-2)]">{COMPARE_DISABLED_TEXT}</b>
                <span>（{comparison.reason}）</span>
              </span>
            )}
          </div>

          <div
            role="region"
            aria-label={`访问趋势数据表（${unitLabel}）`}
            tabIndex={0}
            className="mt-4 max-h-72 overflow-auto rounded-[3px] border border-[var(--sf-line-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
          >
            <table className="w-full border-collapse text-left text-xs">
              <caption className="sr-only">{tableCaption}</caption>
              <thead>
                <tr className="border-b border-[var(--sf-line)] text-caption uppercase tracking-[0.12em] text-[var(--sf-ink-3)]">
                  <th scope="col" className="px-3 py-2 font-medium">
                    {dayGranularity ? '日期' : '月份'}
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    浏览量
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    访客·日
                  </th>
                  {comparison.enabled ? (
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      上一周期浏览量
                      <span className="sr-only">（仅完整{dayGranularity ? '日' : '月份'}）</span>
                    </th>
                  ) : null}
                  <th scope="col" className="px-3 py-2 font-medium">
                    状态
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const compareValue = comparison.enabled ? compareValueFor(row) : null;
                  return (
                    <tr key={row.bucket} className="border-b border-[var(--sf-line-soft)] last:border-b-0">
                      <th
                        scope="row"
                        className="whitespace-nowrap px-3 py-1.5 font-mono font-normal text-[var(--sf-ink-2)]"
                      >
                        {row.bucket}
                      </th>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink)]">
                        {row.missing ? UNKNOWN_VALUE : formatNumber(row.pageViews)}
                      </td>
                      <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink-2)]">
                        {row.missing ? UNKNOWN_VALUE : formatNumber(row.visitorDays)}
                      </td>
                      {comparison.enabled ? (
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink-2)]">
                          {compareValue === null ? (
                            <>
                              <span aria-hidden="true">{UNKNOWN_VALUE}</span>
                              <span className="sr-only">不参与对比（该日期尚未日结）</span>
                            </>
                          ) : (
                            formatNumber(compareValue)
                          )}
                        </td>
                      ) : null}
                      <td className="px-3 py-1.5 text-[var(--sf-ink-3)]">
                        {statusTextOf(row, granularity)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
