import React, { useId, useMemo } from 'react';
import { motion } from 'framer-motion';
import CountUp from '../reactbits/CountUp';
import { fadeUp, staggerContainer } from '../../lib/motion';
import { useStats } from '../../hooks/domains/useStats';
import { useAnalytics } from '../../hooks/domains/useAnalytics';
import { ALPHA2_TO_NUMERIC, ALPHA2_TO_ZH_NAME } from '../../lib/geoConstants';
import {
  GEO_LEVEL_WEIGHTS,
  geoLevelLabel,
  geoLevelWeight,
  type GeoMapDatum,
} from '../../lib/services/statsService';
import {
  analyticsErrorText,
  detailText,
  rangeLabel,
  sectionUnavailableText,
} from '../../lib/analytics/format';
import type {
  AnalyticsOverview,
  AnalyticsRange,
  AnalyticsSeriesPoint,
  AnalyticsUrlIssue,
} from '../../lib/analytics/types';
import DualModeGeoMap from './DualModeGeoMap';
import GeoObservatory from './GeoObservatory';
import MetricReadouts from './MetricReadouts';
import RankedBreakdown, { type RankedBreakdownItem } from './RankedBreakdown';
import TrendPanel from './TrendPanel';

/**
 * 访问统计看板（设计 §3.1 / §4，计划 Task 8）。
 *
 * 公开页 `/stats` 现在是「观测站」：真实 `useAnalytics({ scope: 'public' })`
 * 数据 + Task 6/7 的可访问组件（MetricReadouts / TrendPanel / GeoObservatory /
 * RankedBreakdown）。这一层只做三件事：
 *
 * 1. **诚实的状态机**：首次加载 → 与真实模块同形的骨架；首次失败 → 保留全部
 *    模块位并可原地重试；刷新失败 → 保留上一次成功数据并标注「可能不是最新」；
 *    局部能力失败（浏览 / 互动 / 地理）分别说明，绝不混成整页空数据；
 * 2. **时间范围是 URL 的状态**：7 / 30 / 90 天与 1 年 / 全部历史都通过
 *    `setRange` 写入地址栏，请求与按钮高亮同源；1 年 / 全部历史按月汇总，
 *    公开页不提供任何下钻入口；
 * 3. **不伪造**：更新时间 / 观测窗口 / 覆盖率 / 环比全部来自服务端字段；
 *    地图只有热度档位，小样本国家只提示「存在」不披露计数。
 *
 * 说明（契约缺口）：`/api/analytics/overview` 现在会在 `compare.available` 为真时
 * 返回 `previousSeries`（与当前窗口等长的上一周期逐日序列）。前端只按「当前完整日」
 * 等长裁剪后交给 TrendPanel 画虚线，绝不跨数据源拼一条近似曲线；响应里没有序列时
 * 只说明「本次没有」，不假设接口永远不返回（后端可能灰度/回滚）。
 *
 * `variant="admin"` 暂时保留旧看板，等 Task 9 把 `/admin/stats` 并入
 * `/admin/insights` 后整段删除。
 */

interface StatsDashboardProps {
  variant?: 'public' | 'admin';
}

/* ------------------------------------------------------------------ */
/* 公开观测站                                                          */
/* ------------------------------------------------------------------ */

const RANGE_OPTIONS: readonly AnalyticsRange[] = ['7d', '30d', '90d', '1y', 'all'];

/** 只有这三种状态是「服务端说的」；其余一律按 ready 处理。 */
const GEO_STATUSES = new Set(['ready', 'empty', 'unavailable', 'error']);

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

/** 与 GeoObservatory 的控件保持同一套令牌，不自造第二套设计变量。 */
const CONTROL =
  'min-h-11 rounded-[3px] border px-3 py-1.5 font-mono text-caption transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';
const CONTROL_ON = `${CONTROL} border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)]`;
const CONTROL_OFF = `${CONTROL} border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)]`;
const PANEL = 'min-w-0 overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const PANEL_HEAD = 'mb-2 flex flex-wrap items-baseline justify-between gap-2';
const PANEL_TITLE = 'm-0 text-sm font-semibold tracking-tight text-[var(--sf-ink)]';

/** 真实更新时间：解析失败就返回 null，由 UI 明说「不可用」，不回退到客户端时钟。 */
function formatGeneratedAt(
  value: string | null | undefined,
  timeZone: string | null | undefined,
): { iso: string; label: string } | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const zone = typeof timeZone === 'string' && timeZone ? timeZone : DEFAULT_TIMEZONE;
  try {
    const label = new Intl.DateTimeFormat('zh-CN', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
    return { iso: value, label };
  } catch {
    // 时区标识非法时仍展示真实原始时间，不假装换算过。
    return { iso: value, label: value };
  }
}

/** 观测窗口来自 coverage（服务端口径），不从 series 首末点猜。 */
function windowLabelOf(overview: AnalyticsOverview | null): string | null {
  const coverage = overview?.coverage;
  if (!coverage?.windowStartDay || !coverage?.metricEndDay) return null;
  return `${coverage.windowStartDay} 至 ${coverage.metricEndDay}`;
}

/** 被丢弃的 URL 参数只解释「哪些没生效」，不把值原样回显。 */
function ignoredParamNames(issues: readonly AnalyticsUrlIssue[]): string[] {
  const names: string[] = [];
  for (const issue of issues) {
    if (typeof issue?.param === 'string' && !names.includes(issue.param)) names.push(issue.param);
  }
  return names;
}

/**
 * 数据自身的范围（`meta.range`），不是地址栏里正在请求的范围。
 *
 * 切换范围时 hook 会保留上一次成功数据，此刻 `query.range` 已经是新值，
 * 而数据仍是旧的；标签/口径必须跟数据走，否则就是「新标签配旧数据」。
 */
function displayRangeOf(overview: AnalyticsOverview | null): AnalyticsRange | undefined {
  const raw = overview?.meta?.range;
  if (typeof raw !== 'string') return undefined;
  return (RANGE_OPTIONS as readonly string[]).includes(raw) ? (raw as AnalyticsRange) : undefined;
}

/**
 * 能力限制文案：`POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW` 是服务端明确的
 * 能力边界，不是空数据、也不是可重试的失败。
 */
function capabilityText(detail: string | null | undefined): string {
  const text = detailText(detail);
  return text ? `${text}（服务端能力限制，不是空数据）` : '';
}

/**
 * 环比开关跟着屏上的数据走。
 *
 * `overview.meta.compare` 是这份 payload 的真实口径（服务端按请求回显）；
 * 刚改 URL 的 compare 时 hook 仍保留旧数据，此刻用地址栏的值会把旧 payload
 * 说成新开关（「标签配错数据」）。因此 meta 有布尔值就用它，没有（旧版响应）
 * 才退回请求范围。
 */
function displayCompareOf(
  overview: AnalyticsOverview | null,
  requestedCompare: boolean,
): boolean {
  const metaCompare = overview?.meta?.compare;
  return typeof metaCompare === 'boolean' ? metaCompare : requestedCompare;
}

/**
 * 上一周期逐日序列 → 按当前「完整日」等长裁剪，并给出页面级补充说明。
 *
 * 服务端 `previousSeries` 可能与当前窗口完整日数不同（例如今天尚未日结），
 * TrendPanel 要求严格等长；这里只做等长裁剪，不做补零、不做跨源拼接。
 * 裁剪后仍由 TrendPanel 校验粒度、顺序与是否重叠。
 *
 * 说明只在「页面知道而趋势卡不知道」时给出：
 * - `compare=0`：趋势卡自己会说「环比已关闭」，页面不再多说；
 * - 当前序列没有完整日：趋势卡自己会说「当前序列没有完整日可比较」，
 *   页面绝不能再写成「本次响应没有序列」（那是另一件事实）；
 * - 服务端已判定本轮不可比（90d / 1y / all 或上一窗口未覆盖）：指标卡与趋势卡
 *   都说「暂无可比历史」，页面不再补充序列说明——否则会把「范围不可比」说成
 *   「序列缺失」，还会错误引用并不存在的环比数字；
 * - 响应说「可比」却缺少 / 短于当前完整日的序列：这才是页面该补充的事实。
 */
interface ComparisonSeriesView {
  series: AnalyticsSeriesPoint[] | undefined;
  note: string | null;
}

function comparisonSeriesOf(
  overview: AnalyticsOverview | null,
  compareEnabled: boolean,
): ComparisonSeriesView {
  // 主动关闭：请求根本没问环比，说明「响应没有序列」就是假的。
  if (!compareEnabled) return { series: undefined, note: null };

  const currentSeries = overview?.series ?? [];
  const completeCount = currentSeries.filter((point) => point?.complete !== false).length;
  if (completeCount === 0) return { series: undefined, note: null };

  // 服务端已判定「本轮不可比」（90d / 按月 / 上一窗口未覆盖）：指标卡与趋势卡
  // 都说「暂无可比历史」，页面不能再把它解释成「响应缺序列」。
  if (overview?.compare?.available !== true) return { series: undefined, note: null };

  const previous = overview.previousSeries;
  if (!Array.isArray(previous) || previous.length === 0) {
    return {
      series: undefined,
      note: '本次响应没有可用的上一周期逐日序列，趋势卡暂不绘制对比虚线；环比仍以上方指标卡的完整日日均差为准。',
    };
  }

  const sorted = [...previous]
    .filter((point) => point && typeof point.bucket === 'string')
    .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
  if (sorted.length < completeCount) {
    return {
      series: undefined,
      note: `本次响应的上一周期逐日序列只有 ${sorted.length} 天，少于当前完整日数（${completeCount}），趋势卡暂不绘制对比虚线。`,
    };
  }
  return { series: sorted.slice(sorted.length - completeCount), note: null };
}

function ReadoutsSkeleton() {
  return (
    <div data-testid="readouts-skeleton" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className={`${PANEL} p-5`}>
          <div className="skeleton h-3 w-24" />
          <div className="skeleton mt-4 h-8 w-28" />
          <div className="skeleton mt-3 h-2.5 w-full" />
        </div>
      ))}
    </div>
  );
}

function TrendSkeleton() {
  return (
    <div data-testid="trend-skeleton" className={`${PANEL} p-5`} aria-hidden="true">
      <div className={PANEL_HEAD}>
        <div className="skeleton h-4 w-20" />
        <div className="skeleton h-3 w-16" />
      </div>
      <div className="skeleton w-full" style={{ height: 280 }} />
    </div>
  );
}

function GeoSkeleton() {
  return (
    <div data-testid="geo-skeleton" className={`${PANEL} p-4 sm:p-6`}>
      <div className={PANEL_HEAD}>
        <div>
          <h3 className={PANEL_TITLE}>全球足迹</h3>
          <p className="mt-1.5 text-xs text-[var(--sf-ink-2)]">每一次到访，都在这里留下坐标。</p>
        </div>
      </div>
      <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)]">
        <div className="min-w-0">
          <div
            // `relative` 是遮罩的定位锚点：缺少它时 `absolute inset-0` 会按页面根
            // 节点铺满，把 h1、指标与范围按钮一起盖住（审查问题 1）。
            className="relative flex items-center justify-center rounded-[3px] border border-[var(--sf-line-soft)]"
            style={{ height: 'clamp(280px, 60vw, 520px)' }}
          >
            <div className="skeleton absolute inset-0" aria-hidden="true" />
            <span role="status" className="relative text-xs text-[var(--sf-ink-3)]">
              正在加载地理数据…
            </span>
          </div>
        </div>
        <div className="min-w-0 space-y-3 lg:border-l lg:border-[var(--sf-line-soft)] lg:pl-5">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="space-y-2">
              <div className="skeleton h-4 w-3/4" />
              <div className="skeleton h-1 w-full" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 能力限制下的地理区块：保留模块位，但绝不渲染「当前范围无地理数据」。
 *
 * 服务端在 `POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW` 早退时只给
 * `geo.status = 'empty'` 与空国家列表，那会被读成「这个范围真的没人访问」。
 * 这里按不可用展示，并说明是能力限制、不是没有访问，也不是加载失败。
 */
function GeoCapabilitySection({ note }: { note: string }) {
  const headingId = useId();
  return (
    <section
      role="region"
      aria-label="全球足迹"
      aria-labelledby={headingId}
      data-testid="geo-capability"
      data-status="unavailable"
      className={`${PANEL} p-4 sm:p-6`}
    >
      <div className={PANEL_HEAD}>
        <div>
          <h3 id={headingId} className="m-0 text-base font-semibold tracking-tight text-[var(--sf-ink)]">
            全球足迹
          </h3>
          <p className="mt-1.5 text-xs text-[var(--sf-ink-2)]">每一次到访，都在这里留下坐标。</p>
        </div>
      </div>
      <div
        role="status"
        className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-4 py-10 text-center"
      >
        <p className="m-0 text-sm font-medium text-[var(--sf-ink)]">地理分布未在此范围提供</p>
        <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-[var(--sf-ink-2)]">
          {note} 这不是该范围没有访问，也不是加载失败。
        </p>
      </div>
    </section>
  );
}

function RankedSkeleton({ title }: { title: string }) {
  return (
    <div className={`${PANEL} p-5`} aria-hidden="true">
      <div className={PANEL_HEAD}>
        <h3 className={PANEL_TITLE}>{title}</h3>
        <div className="skeleton h-3 w-12" />
      </div>
      <ul className="m-0 list-none divide-y divide-[var(--sf-line-soft)] p-0">
        {Array.from({ length: 5 }).map((_, index) => (
          <li key={index} className="py-3">
            <div className="skeleton h-4 w-full" />
          </li>
        ))}
      </ul>
    </div>
  );
}

function PublicObservatory() {
  const {
    query,
    overview,
    overviewStatus,
    overviewError,
    urlIssues,
    setRange,
    retryOverview,
  } = useAnalytics({ scope: 'public' });

  const requestedRange = query.range;
  const loading = overview === null && overviewStatus !== 'error';
  const errorOnly = overview === null && overviewStatus === 'error';
  const coverage = overview?.coverage ?? null;
  /** 数据自身的范围；切换中的旧数据不能套上地址栏里的新范围。 */
  const dataRange = displayRangeOf(overview);
  /** 更新中：hook 保留旧数据、同时为新范围取数。 */
  const updating = overview !== null && overviewStatus === 'loading';
  /**
   * 标签口径：有数据时以 `overview.meta.range` 为准（没有就交给 coverage 推导）；
   * 还没有任何数据时才回退到请求范围（骨架/错误态不显示数字）。
   */
  const labelRange = overview ? dataRange : requestedRange;
  const monthly = labelRange === '1y' || labelRange === 'all';
  const updatingText = dataRange
    ? `更新中：正在请求${rangeLabel(requestedRange)}数据，当前仍显示${rangeLabel(dataRange)}的上一份结果。`
    : `更新中：正在请求${rangeLabel(requestedRange)}数据，当前仍显示上一份结果。`;

  const viewsUnavailable = overview?.availability?.views === false;
  const interactionsUnavailable = overview?.availability?.interactions === false;
  /** 能力边界（不是空数据，也不是可重试的失败）。 */
  const capabilityLimited =
    coverage?.detail === 'POLICY_LIMITED' || coverage?.detail === 'CROSS_FILTER_REQUIRES_RAW';
  const capabilityNote = capabilityText(coverage?.detail);
  /**
   * 环比开关跟屏上的数据走（`meta.compare`），没有 meta 才用地址栏。
   * 指标卡与趋势卡必须用同一个值，否则同一页会出现两种说法。
   */
  const compareEnabled = displayCompareOf(overview, query.compare);
  const { series: compareSeries, note: compareNote } = useMemo(
    () => comparisonSeriesOf(overview, compareEnabled),
    [overview, compareEnabled],
  );

  const geoStatus = (() => {
    if (errorOnly) return 'error';
    const status = overview?.geo?.status;
    return typeof status === 'string' && GEO_STATUSES.has(status) ? status : 'ready';
  })();
  /**
   * 能力限制 + 空国家列表：服务端只给 `geo.status = 'empty'`，那会被读成
   * 「这个范围确实没人访问」。改为按不可用展示，保留模块位并解释能力边界，
   * 绝不构造「普通无数据」的假象（也不是未启用 GeoIP，更不是加载失败）。
   */
  const geoCapabilityLimited =
    capabilityLimited && !errorOnly && (overview?.countries ?? []).length === 0;

  const generated = overview ? formatGeneratedAt(overview.meta?.generatedAt, coverage?.timezone) : null;
  const windowLabel = windowLabelOf(overview) ?? (loading ? '加载中…' : '窗口不可用');
  const ignored = ignoredParamNames(urlIssues);

  const postItems = useMemo<RankedBreakdownItem[]>(
    () =>
      (overview?.topPosts ?? []).map((post) => ({
        key: post.key,
        label: post.title || post.slug || post.key,
        value: post.views,
        secondary: post.visitorDays,
        // 只链接站内已发布文章；没解析到 slug 的历史条目保持纯文本。
        href: post.slug ? `/posts/${post.slug}` : undefined,
      })),
    [overview?.topPosts],
  );

  const referrerItems = useMemo<RankedBreakdownItem[]>(
    () =>
      (overview?.topReferrers ?? []).map((referrer) => ({
        key: referrer.key,
        label: referrer.key,
        value: referrer.views,
      })),
    [overview?.topReferrers],
  );

  // 能力限制优先于「不可用」：不能把服务端明确的能力边界说成失败重试。
  // 注意：`POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW` 早退时服务端仍报
  // `availability.views = true`，但排行与地理是空的——因此这里按 `detail` 渲染说明，
  // 不能只在 views=false 时才解释（否则 views=true 会把能力限制伪装成正常空数据）。
  const viewsUnavailableText = capabilityLimited
    ? viewsUnavailable
      ? `浏览指标不可用：${capabilityNote}`
      : `数据能力受限：${capabilityNote}；浏览总量仍可用，内容排行与地理分布在该范围不提供`
    : sectionUnavailableText('views');
  const interactionsUnavailableText = capabilityLimited
    ? `互动指标不可用：${capabilityNote}`
    : sectionUnavailableText('interactions');
  const viewsEmptyText = capabilityLimited
    ? capabilityNote
    : viewsUnavailable
      ? sectionUnavailableText('views')
      : '当前范围暂无内容数据';

  return (
    <div
      data-testid="observatory"
      // data-range 是地址栏/请求的范围（导航状态）；data-displayed-range 是这屏
      // 数据自身的范围。两者在「更新中」会短暂不同，测试与样式都可区分。
      data-range={requestedRange}
      data-displayed-range={dataRange ?? ''}
      aria-busy={loading || updating}
      className="space-y-4"
    >
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
          <p data-testid="observatory-window" className="m-0 text-[var(--sf-ink-2)]">
            <span className="font-mono tracking-[0.14em] text-[var(--sf-ink-3)]">观测窗口</span>{' '}
            <span className="font-mono tabular-nums">{windowLabel}</span>
          </p>
          <p data-testid="observatory-freshness" className="m-0 text-[var(--sf-ink-3)]">
            {generated ? (
              <>
                {'更新于 '}
                <time dateTime={generated.iso} className="font-mono tabular-nums">
                  {generated.label}
                </time>
              </>
            ) : (
              '更新时间不可用'
            )}
          </p>
        </div>

        <div data-testid="observatory-range" role="group" aria-label="时间范围" className="flex flex-wrap gap-2">
          {RANGE_OPTIONS.map((option) => {
            const active = option === requestedRange;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                onClick={() => setRange(option)}
                className={active ? CONTROL_ON : CONTROL_OFF}
              >
                {rangeLabel(option)}
              </button>
            );
          })}
        </div>

        {monthly ? (
          <p className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]">
            近 1 年与全部历史按月汇总，只提供总量与趋势；公开页不提供下钻、地区或设备明细。
          </p>
        ) : null}

        {ignored.length > 0 ? (
          <p
            data-testid="url-issues"
            role="status"
            className="m-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-caption leading-relaxed text-[var(--sf-ink-2)]"
          >
            已忽略链接中不适用的参数：{ignored.join('、')}（公开统计不支持管理筛选、分页与下钻）。
          </p>
        ) : null}

        {capabilityNote ? (
          <p role="status" className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]">
            {capabilityNote}
          </p>
        ) : null}
      </header>

      {/* 更新中：旧数据仍在屏上，必须显式说明而不是让新按钮配旧数字。 */}
      {updating ? (
        <p
          data-testid="observatory-updating"
          role="status"
          className="m-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-caption leading-relaxed text-[var(--sf-ink-2)]"
        >
          {updatingText}
        </p>
      ) : null}

      {/* 刷新失败：保留上一次成功数据，只标注它可能不是最新。 */}
      {overview && overviewError ? (
        <div
          role="alert"
          data-testid="observatory-stale"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 text-xs text-[var(--sf-ink-2)]"
        >
          <span>
            {analyticsErrorText(overviewError)} 以下为上一次成功获取的聚合数据，可能不是最新。
          </span>
          <button type="button" onClick={retryOverview} className={CONTROL_OFF}>
            重试刷新
          </button>
        </div>
      ) : null}

      {/* 1. 四项核心指标 */}
      {loading ? (
        <ReadoutsSkeleton />
      ) : overview ? (
        <MetricReadouts
          metrics={overview.metrics}
          compare={overview.compare}
          coverage={overview.coverage}
          // 标签跟数据范围走：更新中仍显示旧数据的「近 30 天」，不提前换成新范围。
          range={dataRange}
          // 标签跟数据走：`meta.compare` 才是这份 payload 的环比口径，
          // 只有旧版响应没有该字段时才退回地址栏。compare=0 显示「环比已关闭」。
          compareEnabled={compareEnabled}
        />
      ) : (
        <section
          role="alert"
          data-testid="metric-error"
          className={`${PANEL} flex flex-wrap items-center justify-between gap-3 p-5`}
        >
          <p className="m-0 text-sm text-[var(--sf-ink-2)]">{sectionUnavailableText('views')}</p>
          <button type="button" onClick={retryOverview} className={CONTROL_OFF}>
            重试浏览数据
          </button>
        </section>
      )}

      {capabilityLimited || viewsUnavailable ? (
        <p
          data-testid={capabilityLimited ? 'views-capability' : 'views-unavailable'}
          role="status"
          className="m-0 text-caption text-[var(--sf-ink-2)]"
        >
          {viewsUnavailableText}
        </p>
      ) : null}
      {interactionsUnavailable ? (
        <p
          data-testid={capabilityLimited ? 'interactions-capability' : 'interactions-unavailable'}
          role="status"
          className="m-0 text-caption text-[var(--sf-ink-2)]"
        >
          {interactionsUnavailableText}
        </p>
      ) : null}

      {/* 2. 浏览趋势（图表懒加载 + 等价数据表） */}
      {loading ? (
        <TrendSkeleton />
      ) : (
        <TrendPanel
          series={overview?.series ?? []}
          compareSeries={compareSeries}
          coverage={coverage}
          // 与指标卡同一个开关：false 时趋势卡说「环比已关闭」，不说「暂无可比历史」。
          compareEnabled={compareEnabled}
          // 更新中保留旧趋势表（TrendPanel 不退回骨架），只用 busy 标记刷新。
          loading={updating}
          error={errorOnly ? overviewError : null}
          onRetry={retryOverview}
        />
      )}

      {/* 响应说「可比」但没给出能对齐的序列时，页面补充这条数据层事实；
          当前序列没有完整日 / 环比已关闭两种情况由趋势卡自己解释，页面不重复。 */}
      {compareNote ? (
        <p data-testid="compare-note" className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]">
          {compareNote}
        </p>
      ) : null}

      {/* 3. 全球足迹：地图 + 国家 / 地区热度排行，各种状态都保留区块；
          能力限制下按「不可用/限制」展示，而不是「当前范围无地理数据」。 */}
      {loading ? (
        <GeoSkeleton />
      ) : geoCapabilityLimited ? (
        <GeoCapabilitySection note={capabilityNote} />
      ) : (
        <GeoObservatory
          countries={overview?.countries ?? []}
          hasSmallCountries={overview?.hasSmallCountries ?? ((overview?.smallCountryCount ?? 0) > 0)}
          smallCountryCount={overview?.smallCountryCount ?? 0}
          status={geoStatus}
          onRetry={retryOverview}
        />
      )}

      {/* 4. 热门内容与访问来源 */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        {loading ? (
          <>
            <RankedSkeleton title="热门内容" />
            <RankedSkeleton title="访问来源" />
          </>
        ) : (
          <>
            <RankedBreakdown
              title="热门内容"
              caption="仅统计已发布文章的当前标题与浏览量；已下架文章不公开标题。"
              items={postItems}
              emptyText={viewsEmptyText}
            />
            <RankedBreakdown
              title="访问来源"
              caption="来源按 origin 聚合，不含完整 URL、查询参数或引荐页面正文。"
              items={referrerItems}
              emptyText={viewsEmptyText}
            />
          </>
        )}
      </div>

      <p
        data-testid="observatory-privacy"
        className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]"
      >
        口径：数据来自按日匿名标识与聚合统计。公开页只展示总量、热度档位与已发布内容，
        不提供原始访问记录，也不提供地区 / 来源 / 设备的下钻明细。
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 旧管理看板（Task 9 把 /admin/stats 并入 /admin/insights 后整段删除） */
/* ------------------------------------------------------------------ */

/**
 * 合并 / 归一后的国家条目。
 * `numeric` 只用于世界地图定位，缺失时该国仍参与排行与计数（不虚构地图区域）；
 * `weight` 仅表示热度档位。
 */
interface GeoEntry extends GeoMapDatum {
  country: string;
  numeric?: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  desktop: '桌面',
  mobile: '手机',
  tablet: '平板',
  bot: '爬虫',
};

/** 校验链接安全性，防止 javascript: 等协议注入 */
function safeHref(path: string): string {
  return path.startsWith('/') && !path.startsWith('//') ? path : '#';
}

function LegacyAdminStats() {
  const { data, error } = useStats({ variant: 'admin' });
  // 确保 SSR 和客户端首次渲染一致（都显示骨架屏）
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    setMounted(true);
  }, []);

  // 公开地理数据：国家 + 热度等级（无 views / uniqueVisitors / regions）
  const geoCountries = data?.geo?.countries;

  // 以下计算在 data 存在时才会执行，使用 useMemo 缓存结果
  // 注意：useMemo 必须在所有条件 return 之前调用，违反 Hooks 规则会导致崩溃
  const geoEntries = useMemo<GeoEntry[]>(() => {
    // HK/TW/MO 已合并到中国（world-zh.json 中无独立条目），合并后取最高档位；
    // 地图色阶、国家计数与排行榜共用这一套规则。
    const MERGE_TO_CN = new Set(['HK', 'TW', 'MO']);
    const merged = new Map<string, GeoEntry>();
    for (const c of geoCountries ?? []) {
      const country = MERGE_TO_CN.has(c.country) ? 'CN' : c.country;
      const weight = geoLevelWeight(c.level);
      // 等级无法识别时不编造档位；其余国家全部保留，numeric 只影响地图绘制。
      if (!weight) continue;
      const previous = merged.get(country);
      if (!previous) {
        merged.set(country, {
          country,
          numeric: ALPHA2_TO_NUMERIC[country],
          level: c.level,
          weight,
          // 无中文名时退回国家代码，仍然可展示。
          name: ALPHA2_TO_ZH_NAME[country] || country,
        });
      } else if (weight > previous.weight) {
        previous.level = c.level;
        previous.weight = weight;
      }
    }
    // 热度档位降序；同一档位按国家代码升序。等级本身不能比较精确热度，
    // 固定用代码顺序可以保证确定性，也不泄漏任何数量信息。
    return [...merged.values()].sort(
      (a, b) => b.weight - a.weight || (a.country < b.country ? -1 : a.country > b.country ? 1 : 0),
    );
  }, [geoCountries]);

  // 只有能映射到世界地图 numeric 的国家才绘制区域；其余仍出现在排行榜与计数里。
  const worldMapData = useMemo<Record<string, GeoMapDatum>>(() => {
    const result: Record<string, GeoMapDatum> = {};
    for (const entry of geoEntries) {
      if (!entry.numeric) continue;
      result[entry.numeric] = { level: entry.level, weight: entry.weight, name: entry.name };
    }
    return result;
  }, [geoEntries]);

  const mapRegionCount = Object.keys(worldMapData).length;
  const hasUnmappedCountries = geoEntries.length > mapRegionCount;

  if (error) {
    return (
      <div className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-10 text-center text-sm text-[var(--sf-ink-2)]">
        统计数据暂时不可用，请稍后再试。
      </div>
    );
  }

  // SSR 和客户端首次渲染都显示骨架屏，避免 hydration 不匹配。
  // 骨架必须与真实结构「等高」：原先只有一行 4 张卡（约 96px），数据到达后整块
  // 长到 1400px 以上，把页脚推下去，是 /stats/ CLS 0.22 的主因。
  if (!mounted || !data) {
    return (
      <div className="space-y-6" aria-busy="true">
        {/* 读数卡 */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-24 rounded-[3px]" />
          ))}
        </div>
        {/* 30 天趋势 */}
        <div className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
          <div className="mb-4 skeleton h-4 w-32" />
          <div className="skeleton h-28 w-full" />
        </div>
        {/* 热门页面 / 访问来源 */}
        <div className="grid gap-4 lg:grid-cols-2">
          {[0, 1].map((col) => (
            <div key={col} className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
              <div className="mb-4 skeleton h-4 w-28" />
              <ul className="m-0 list-none divide-y divide-[var(--sf-line-soft)] p-0">
                {Array.from({ length: 10 }).map((_, i) => (
                  <li key={i} className="py-2">
                    <div className="skeleton h-4 w-full" />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {/* 访客地理分布 */}
        <div className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-4 sm:p-6">
          <div className="mb-6 flex items-end justify-between gap-3">
            <div className="skeleton h-5 w-40" />
            <div className="skeleton h-4 w-24" />
          </div>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_220px]">
            <div className="skeleton h-[480px] rounded-[3px]" />
            <div className="space-y-5">
              {Array.from({ length: 10 }).map((_, i) => (
                <div key={i} className="skeleton h-8" />
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const readouts = [
    { label: '总访问量', value: data.totalViews },
    { label: '今日访问', value: data.todayViews },
    { label: '独立访客（30天）', value: data.uniqueVisitors },
    { label: '统计天数', value: data.daily.length },
  ];
  const maxDaily = Math.max(1, ...data.daily.map((d) => d.views));

  return (
    <motion.div variants={staggerContainer(0.08)} initial="hidden" animate="visible" className="space-y-6">
      {/* 数字读数 */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {readouts.map((readout) => (
          <motion.div
            key={readout.label}
            variants={fadeUp}
            className="relative overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5 transition-colors hover:border-[var(--sf-line-strong)]"
          >
            <span className="absolute left-0 top-0 h-px w-10 bg-[var(--sf-accent)]" aria-hidden="true" />
            <div className="font-mono text-3xl font-bold leading-none tracking-tight text-[var(--sf-ink)] tabular-nums">
              <CountUp to={readout.value} duration={1.2} />
            </div>
            <div className="mt-2 font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">{readout.label}</div>
          </motion.div>
        ))}
      </div>

      {/* 30 天趋势（自绘 SVG 柱状图） */}
      <motion.div variants={fadeUp} className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
        <h3 className="mb-4 text-sm font-semibold tracking-tight text-[var(--sf-ink)]">近 30 天访问趋势</h3>
        {data.daily.length === 0 ? (
          <p className="py-8 text-center text-sm text-[var(--sf-ink-3)]">暂无数据</p>
        ) : (
          <svg viewBox={`0 0 ${data.daily.length * 12} 120`} className="h-28 w-full" role="img" aria-label="近30天每日访问量柱状图">
            {data.daily.map((d, i) => {
              const h = Math.max(2, Math.round((d.views / maxDaily) * 100));
              return (
                <rect
                  key={d.date}
                  x={i * 12 + 1}
                  y={110 - h}
                  width={10}
                  height={h}
                  rx={2}
                  tabIndex={0}
                  aria-label={`${d.date}：${d.views} 次访问`}
                  className="fill-[var(--sf-accent)] opacity-70 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:stroke-[var(--sf-ink)] focus-visible:stroke-2 focus-visible:outline-2 focus-visible:outline-[var(--sf-accent)]"
                >
                  <title>{`${d.date}：${d.views} 次访问`}</title>
                </rect>
              );
            })}
          </svg>
        )}
      </motion.div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* 热门页面 */}
        <motion.div variants={fadeUp} className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
          <h3 className="mb-4 text-sm font-semibold tracking-tight text-[var(--sf-ink)]">热门页面 Top 10</h3>
          <ol className="divide-y divide-[var(--sf-line-soft)] text-sm">
            {data.topPages.length === 0 && <li className="text-[var(--sf-ink-3)]">暂无数据</li>}
            {data.topPages.map((p, i) => (
              <li key={p.path} className="flex items-baseline gap-3 py-2">
                <span className="w-5 shrink-0 text-right font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                <a href={safeHref(p.path)} className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)] no-underline transition-colors hover:text-[var(--sf-accent-ink)]">{p.path}</a>
                <span className="shrink-0 font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">{p.views}</span>
              </li>
            ))}
          </ol>
        </motion.div>

        {/* 来源 */}
        <motion.div variants={fadeUp} className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
          <h3 className="mb-4 text-sm font-semibold tracking-tight text-[var(--sf-ink)]">访问来源 Top 10</h3>
          <ol className="divide-y divide-[var(--sf-line-soft)] text-sm">
            {data.topReferrers.length === 0 && <li className="text-[var(--sf-ink-3)]">暂无数据</li>}
            {data.topReferrers.map((r, i) => (
              <li key={r.referrer} className="flex items-baseline gap-3 py-2">
                <span className="w-5 shrink-0 text-right font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)]">{r.referrer}</span>
                <span className="shrink-0 font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">{r.views}</span>
              </li>
            ))}
          </ol>
        </motion.div>
      </div>

      {/* 访客地理分布 - 所有变体都显示；数据只有国家级热度等级 */}
      {geoEntries.length > 0 && (
        <motion.div variants={fadeUp} className="overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-4 sm:p-6">
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold tracking-tight text-[var(--sf-ink)]">访客地理分布</h3>
              <p className="mt-1.5 text-xs text-[var(--sf-ink-2)]">每一次到访，都在这里留下足迹。</p>
            </div>
            <span className="text-xs text-[var(--sf-ink-3)]"><b className="mr-1 font-mono text-base font-medium text-[var(--sf-accent)] tabular-nums">{geoEntries.length}</b> 个国家 / 地区</span>
          </div>
          <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_220px]">
            {/* 地图：只绘制能映射到世界地图 numeric 的国家/地区 */}
            <div className="min-w-0">
              <DualModeGeoMap worldData={worldMapData} />
              {hasUnmappedCountries && (
                <p className="mt-3 text-caption leading-relaxed text-[var(--sf-ink-3)]">
                  地图仅展示可识别区域，其余国家 / 地区计入排行。
                </p>
              )}
            </div>
            {/* 排名 */}
            <div className="min-w-0 border-t border-[var(--sf-line-soft)] pt-5 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-2">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h4 className="text-xs font-semibold text-[var(--sf-ink-2)]">热度排行</h4>
                <span className="font-mono text-caption tracking-wider text-[var(--sf-ink-3)]">TOP 10</span>
              </div>
              <p className="mb-5 text-caption leading-relaxed text-[var(--sf-ink-3)]">仅展示热度等级，不含精确访问量。</p>
              <div className="space-y-5" data-testid="geo-ranking">
                {geoEntries.slice(0, 10).map((c, i) => (
                  <div key={c.country} className="flex items-center gap-3">
                    <span className="w-5 shrink-0 text-right font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-[var(--sf-ink)]">{c.name}</span>
                        <span className="shrink-0 rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-caption text-[var(--sf-ink-2)]">
                          热度：{geoLevelLabel(c.level)}
                        </span>
                      </div>
                      <div className="mt-2 h-1 overflow-hidden bg-[var(--sf-line-soft)]">
                        <div
                          className="h-full bg-[var(--sf-accent)]"
                          style={{ width: `${(c.weight / GEO_LEVEL_WEIGHTS.high) * 100}%` }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </motion.div>
      )}

      {/* admin 变体：UA 分类分布 */}
      {data.detail && (
        <motion.div variants={fadeUp} className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5">
          <h3 className="mb-4 text-sm font-semibold tracking-tight text-[var(--sf-ink)]">设备分布（30 天）</h3>
          <div className="flex flex-wrap gap-2">
            {data.detail.uaCategories.map((c) => (
              <span key={c.category} className="inline-flex items-center rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-2.5 py-1 text-caption text-[var(--sf-ink-2)]">
                {CATEGORY_LABELS[c.category] || c.category}{' '}
                <span className="font-mono text-[var(--sf-ink-3)] tabular-nums">· {c.views}</span>
              </span>
            ))}
          </div>
        </motion.div>
      )}
    </motion.div>
  );
}

/**
 * 公开页默认导出观测站；`variant="admin"` 保持旧看板直到 Task 9 迁移。
 * 两个变体是彼此独立的组件，因此 Hooks 调用顺序在各自内部稳定。
 */
export default function StatsDashboard({ variant = 'public' }: StatsDashboardProps) {
  if (variant === 'admin') return <LegacyAdminStats />;
  return <PublicObservatory />;
}
