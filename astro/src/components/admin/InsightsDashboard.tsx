import React, { useCallback, useMemo } from 'react';

import { useAnalytics } from '../../hooks/domains/useAnalytics';
import { useAdminAuth, type AdminRole } from '../../hooks/useAdminAuth';
import {
  ANALYTICS_FILTER_NAMES,
  ANALYTICS_RANGES,
  type AnalyticsDimension,
  type AnalyticsDrilldown,
  type AnalyticsError,
  type AnalyticsFilterName,
  type AnalyticsOverview,
  type AnalyticsQueryState,
  type AnalyticsRange,
  type AnalyticsScope,
  type AnalyticsSectionStatus,
  type AnalyticsSeriesPoint,
  type AnalyticsUrlIssue,
} from '../../lib/analytics/types';
import {
  analyticsErrorText,
  rangeLabel,
  sectionUnavailableText,
} from '../../lib/analytics/format';
import MetricReadouts from '../stats/MetricReadouts';
import RankedBreakdown, { type RankedBreakdownItem } from '../stats/RankedBreakdown';
import TrendPanel from '../stats/TrendPanel';
import AnalyticsFilters, {
  buildInsightsFilterOptions,
  type AnalyticsFilterOptions,
} from './analytics/AnalyticsFilters';
import DimensionExplorer from './analytics/DimensionExplorer';
import DrilldownPanel from './analytics/DrilldownPanel';
import ExportPanel from './analytics/ExportPanel';

/**
 * 后台分析工作台 `/admin/insights`（计划 Task 9 / 设计 §3.2、§6.2、§8）。
 *
 * 这一层负责三件事：
 *
 * 1. **权限决定 scope，而不是决定「藏起来」**：
 *    - author 用 `useAnalytics({ scope: 'public' })`：请求里永远不会出现
 *      country / region / device / dimension / page，也不会打需要 step-up 的
 *      drilldown，管理数据在传输层就够不到；
 *    - admin / super_admin 用 `scope: 'admin'`：canonical URL 显式 `compare=1/0`，
 *      交叉筛选、对象下钻与 CSV 导出都是已实现能力（下钻 / 导出仍由服务端强制
 *      step-up 二次验证）。
 *    页面本身 `requiredRole="author"`，作者保留总览阅读权限。
 *
 * 2. **URL 是唯一事实来源**：筛选组件发出完整、已净化的查询，这里只做「与当前
 *    query 的差异」，通过 `useAnalytics` 的 setter 写回地址栏。刷新、前进、后退
 *    都由 hook 重新解析 URL，没有任何本地筛选状态可以和地址栏打架。
 *
 * 3. **复用公开观测站原语**：指标卡、趋势图（含等价数据表）与排行都来自
 *    Task 6/7 的组件，口径说明与公开页完全一致，不复制一套数字。
 *
 * 4. **下钻是显式动作**：admin 总览首屏只取 overview，绝不自动请求 step-up 的
 *    drilldown（否则打开页面就弹二次验证）。用户点「进入分析 / 维度项」后才激活，
 *    激活态写进 URL（`dimension` + 筛选），刷新 / 后退 / 复制链接都能恢复；
 *    「退出维度分析 / 清除全部筛选」回到 idle 并停止请求。
 *
 * CSV 导出是真实能力，不是占位：由 <ExportPanel> 独立完成，
 * 只对 admin / super_admin 挂载；它使用当前 query 的维度与筛选，不复用页面
 * 上的 overview / drilldown 分页数据；导出窗口以服务端 CSV 为权威。 */

const PANEL = 'min-w-0 overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const NOTE =
  'm-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-caption leading-relaxed text-[var(--sf-ink-2)]';
const BUTTON =
  'min-h-9 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';

const ROLE_RANK: Record<AdminRole, number> = {
  reader: 0,
  author: 1,
  admin: 2,
  super_admin: 3,
};

/** 设备值的可读名称（与筛选器同一套口径，不改服务端 key）。 */
const DEVICE_LABELS: Record<string, string> = {
  desktop: '桌面',
  mobile: '手机',
  tablet: '平板',
  bot: '爬虫',
};

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

function rankOf(role: AdminRole | null): number {
  return role && role in ROLE_RANK ? ROLE_RANK[role] : 0;
}

/** 数据自身的范围（`meta.range`）；地址栏里的请求范围未必已经生效。 */
function displayRangeOf(overview: AnalyticsOverview | null): AnalyticsRange | undefined {
  const raw = overview?.meta?.range;
  if (typeof raw !== 'string') return undefined;
  return (ANALYTICS_RANGES as readonly string[]).includes(raw)
    ? (raw as AnalyticsRange)
    : undefined;
}

/** 观测窗口来自 coverage（服务端口径），不从 series 首末点猜。 */
function windowLabelOf(overview: AnalyticsOverview | null): string {
  const coverage = overview?.coverage;
  if (!coverage?.windowStartDay || !coverage?.metricEndDay) return '窗口不可用';
  return `${coverage.windowStartDay} 至 ${coverage.metricEndDay}`;
}

/** 真实更新时间：解析失败就明说不可用，不回退到客户端时钟。 */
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
    return { iso: value, label: value };
  }
}

/** 被丢弃的 URL 参数只解释「哪些没生效」，不回显值（避免把管理筛选值带到作者界面）。 */
function ignoredParamNames(issues: readonly AnalyticsUrlIssue[]): string[] {
  const names: string[] = [];
  for (const issue of issues) {
    if (typeof issue?.param === 'string' && !names.includes(issue.param)) {
      names.push(issue.param);
    }
  }
  return names;
}

/**
 * 公开范围只展示「确实来自链接」的 issue。
 *
 * `ADMIN_ONLY_PARAM + compare` 只可能由 hook 的 `setCompare` 在公开范围里
 * 主动拒绝时产生（`parseAnalyticsUrl` 从不对 compare 产生这个 code）；
 * 公开界面已经没有这个开关，再回显只会把「不存在的操作」伪造成「链接参数没生效」。
 */
function visibleUrlIssues(
  issues: readonly AnalyticsUrlIssue[],
  scope: AnalyticsScope,
): AnalyticsUrlIssue[] {
  return issues.filter((issue) => !(
    scope === 'public'
    && issue.param === 'compare'
    && issue.code === 'ADMIN_ONLY_PARAM'
  ));
}

/**
 * 上一周期逐日序列 → 按当前「完整日」等长裁剪（与公开页同一规则）。
 * 只裁剪，不补零、不跨源拼接；剩余校验交给 TrendPanel。
 */
function comparisonSeriesOf(overview: AnalyticsOverview | null): AnalyticsSeriesPoint[] | undefined {
  const previous = overview?.previousSeries;
  if (!Array.isArray(previous) || previous.length === 0) return undefined;
  const completeCount = (overview?.series ?? []).filter((point) => point?.complete !== false).length;
  if (completeCount === 0) return undefined;
  const sorted = [...previous]
    .filter((point) => point && typeof point.bucket === 'string')
    .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
  if (sorted.length < completeCount) return undefined;
  return sorted.slice(sorted.length - completeCount);
}

function MetricsSkeleton() {
  return (
    <div data-testid="metrics-skeleton" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className={`${PANEL} p-5`} aria-hidden="true">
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
      <div className="skeleton h-4 w-24" />
      <div className="skeleton mt-4 w-full" style={{ height: 280 }} />
    </div>
  );
}

function RankingsSkeleton() {
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2" aria-hidden="true">
      {[0, 1].map((index) => (
        <div key={index} className={`${PANEL} p-5`}>
          <div className="skeleton h-4 w-24" />
          {Array.from({ length: 4 }).map((_, row) => (
            <div key={row} className="skeleton mt-3 h-4 w-full" />
          ))}
        </div>
      ))}
    </div>
  );
}

function WorkbenchSkeleton() {
  return (
    <div data-testid="insights-skeleton" aria-busy="true" className="space-y-4">
      <div className={`${PANEL} h-24`} />
      <MetricsSkeleton />
      <TrendSkeleton />
    </div>
  );
}

/**
 * 维度分析区（交叉筛选 + 对象下钻，均为已实现能力）。
 *
 * - **首屏不取数**：`drilldownActive === false` 时只显示入口与说明，
 *   DimensionExplorer 不请求、不弹 step-up；
 * - **用户显式进入**：点「进入分析」或某个维度 tab 才调用 activateDrilldown /
 *   setDimension，dimension 与筛选写回 URL，刷新 / 后退 / 复制链接都能恢复；
 * - **对象详情**：当前维度选中对象后渲染 DrilldownPanel（对象标题、趋势、关联维度
 *   分布与返回上级），文章只有已发布且有 slug 才有站内链接；
 * - 导出由同级的 ExportPanel 独立完成（只对 admin / super_admin 挂载）。
 */
interface DrilldownSectionProps {
  query: AnalyticsQueryState;
  drilldown: AnalyticsDrilldown | null;
  drilldownActive: boolean;
  status: AnalyticsSectionStatus;
  error: AnalyticsError | null;
  onActivate: () => void;
  onDimension: (dimension: AnalyticsDimension) => void;
  onSelect: (key: string) => void;
  onPage: (page: number) => void;
  onFilter: (name: AnalyticsFilterName, value: string | null) => void;
  onBack: () => void;
  onExit: () => void;
  onRetry: () => void;
}

const DIMENSION_OBJECT_FILTER: Record<AnalyticsDimension, AnalyticsFilterName> = {
  post: 'postId',
  path: 'path',
  referrer: 'referrerOrigin',
  country: 'country',
  region: 'region',
  device: 'device',
};

/** 当前维度已经选中的对象键（用于表格高亮与详情面板是否出现）。 */
function selectedObjectKey(
  query: AnalyticsQueryState,
  dimension: AnalyticsDimension,
): string | null {
  const name = dimension === 'country' && query.filters.region
    ? 'region'
    : DIMENSION_OBJECT_FILTER[dimension];
  const value = query.filters[name];
  return typeof value === 'string' && value ? value : null;
}

function DrilldownSection({
  query,
  drilldown,
  drilldownActive,
  status,
  error,
  onActivate,
  onDimension,
  onSelect,
  onPage,
  onFilter,
  onBack,
  onExit,
  onRetry,
}: DrilldownSectionProps) {
  const dimension = query.dimension ?? 'post';
  const objectKey = selectedObjectKey(query, dimension);

  return (
    <div data-testid="insights-drilldown" className="space-y-3">
      <DimensionExplorer
        dimension={dimension}
        items={drilldown?.items ?? []}
        pagination={drilldown?.pagination ?? null}
        active={drilldownActive}
        status={status}
        error={error}
        detail={drilldown?.coverage?.detail ?? null}
        selectedKey={objectKey}
        onSelect={onSelect}
        onPage={onPage}
        onDimension={onDimension}
        onActivate={onActivate}
        onRetry={onRetry}
      />

      {drilldownActive && objectKey ? (
        <DrilldownPanel
          query={query}
          drilldown={drilldown}
          status={status}
          error={error}
          onFilter={onFilter}
          onBack={onBack}
          onRetry={onRetry}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {drilldownActive ? (
          <button type="button" onClick={onExit} data-testid="drilldown-exit" className={BUTTON}>
            退出维度分析（清空筛选）
          </button>
        ) : null}
      </div>
    </div>
  );
}

interface WorkbenchProps {
  scope: AnalyticsScope;
  canDrilldown: boolean;
}

function InsightsWorkbench({ scope, canDrilldown }: WorkbenchProps) {
  const {
    query,
    overview,
    overviewStatus,
    overviewError,
    urlIssues,
    drilldown,
    drilldownStatus,
    drilldownError,
    drilldownActive,
    activateDrilldown,
    deactivateDrilldown,
    setRange,
    setFilter,
    clearFilters,
    setCompare,
    setDimension,
    setPage,
    retryOverview,
    retryDrilldown,
  } = useAnalytics({ scope });

  const loading = overview === null && overviewStatus !== 'error';
  const errorOnly = overview === null && overviewStatus === 'error';
  const updating = overview !== null && overviewStatus === 'loading';

  const options = useMemo<AnalyticsFilterOptions>(
    () => buildInsightsFilterOptions(overview),
    [overview],
  );

  /**
   * 应用筛选组件发来的完整查询：只对与当前 query 不同的部分调用 setter。
   * setter 内部以 hook 的最新 query 为基线，因此连续调用得到的是同一份
   * canonical URL，而不是零散的本地筛选项。
   */
  const applyNextQuery = useCallback(
    (next: AnalyticsQueryState) => {
      const changed = ANALYTICS_FILTER_NAMES.filter(
        (name) => (next.filters[name] ?? '') !== (query.filters[name] ?? ''),
      );
      const nextCount = ANALYTICS_FILTER_NAMES.filter(
        (name) => (next.filters[name] ?? '') !== '',
      ).length;
      const currentCount = ANALYTICS_FILTER_NAMES.filter(
        (name) => (query.filters[name] ?? '') !== '',
      ).length;

      if (changed.length === 0 && next.range === query.range && next.compare === query.compare) {
        return;
      }

      if (changed.length > 0 && nextCount === 0 && currentCount > 0) {
        // 一次「清除全部」只产生一条历史，而不是逐个筛选各写一次地址栏。
        clearFilters();
      } else {
        for (const name of changed) {
          setFilter(name, next.filters[name] ?? null);
        }
      }
      if (next.range !== query.range) setRange(next.range);
      // 环比开关是 admin canonical 的显式参数；公开范围没有这个控件，
      // 调用 setCompare 只会产生一条伪造的「链接参数被忽略」issue。
      if (scope === 'admin' && next.compare !== query.compare) setCompare(next.compare);
    },
    [clearFilters, query, scope, setCompare, setFilter, setRange],
  );

  const selectRankingFilter = useCallback(
    (name: AnalyticsFilterName) => (key: string) => {
      // 排行点击是单次动作：直接交给 hook 的 setter（互斥与维度跟随都在 hook 内）。
      // hook 会把这次显式选择视为下钻激活，并写回 URL。
      setFilter(name, key);
    },
    [setFilter],
  );

  /**
   * 「返回上级」：只清掉当前维度的对象筛选，保留时间范围与维度（回到维度列表）。
   * 退出整个下钻由「退出维度分析」负责（清空筛选并回到 idle、停止请求）。
   */
  const backToDimensionList = useCallback(() => {
    const dimension = query.dimension ?? 'post';
    const name = dimension === 'country' && query.filters.region
      ? 'region'
      : DIMENSION_OBJECT_FILTER[dimension];
    setFilter(name, null);
  }, [query.dimension, query.filters.region, setFilter]);

  /** 维度表里点选对象：按当前维度换成对应筛选键（同一次动作里激活下钻）。 */
  const selectDimensionObject = useCallback(
    (key: string) => {
      const dimension = query.dimension ?? 'post';
      const name = DIMENSION_OBJECT_FILTER[dimension];
      setFilter(name, key);
    },
    [query.dimension, setFilter],
  );

  const coverage = overview?.coverage ?? null;
  const dataRange = displayRangeOf(overview);
  const labelRange = overview ? dataRange : query.range;
  const compareSeries = comparisonSeriesOf(overview);
  const ignored = ignoredParamNames(visibleUrlIssues(urlIssues, scope));
  const generated = overview ? formatGeneratedAt(overview.meta?.generatedAt, coverage?.timezone) : null;
  const windowLabel = windowLabelOf(overview);
  const viewsUnavailable = overview?.availability?.views === false;
  const interactionsUnavailable = overview?.availability?.interactions === false;

  const postItems = useMemo<RankedBreakdownItem[]>(
    () =>
      (overview?.topPosts ?? []).map((post) => ({
        key: post.key,
        // 不回显内部 id 当标题：没有标题就用中性占位，避免把 key 误读成标题。
        label: post.title || post.slug || '未返回标题的文章',
        value: post.views,
        secondary: post.visitorDays,
        // 只链接站内已发布文章；下架/删除的文章保留聚合但不公开标题跳转。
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
  const countryItems = useMemo<RankedBreakdownItem[]>(
    () =>
      (overview?.countries ?? []).map((country) => ({
        key: country.key,
        label: country.key,
        level: country.level,
      })),
    [overview?.countries],
  );
  const deviceItems = useMemo<RankedBreakdownItem[]>(
    () =>
      (overview?.topDevices ?? []).map((device) => ({
        key: device.key,
        label: DEVICE_LABELS[device.key] ?? device.key,
        value: device.views,
        secondary: device.visitorDays,
      })),
    [overview?.topDevices],
  );

  const analyzeNote = ignored.length > 0
    ? `已忽略链接中不适用的参数：${ignored.join('、')}（${
      scope === 'public'
        ? '作者总览不支持地区、设备、下钻与分页参数'
        : '参数值不合法或与当前维度冲突'
    }）。`
    : '';

  return (
    <div
      data-testid="insights-workbench"
      data-scope={scope}
      aria-busy={loading || updating}
      className="space-y-4"
    >
      <header className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
          <p data-testid="insights-window" className="m-0 text-[var(--sf-ink-2)]">
            <span className="font-mono tracking-[0.14em] text-[var(--sf-ink-3)]">观测窗口</span>{' '}
            <span className="font-mono tabular-nums">{loading ? '加载中…' : windowLabel}</span>
            {overview ? (
              <span className="ml-2 font-mono text-[var(--sf-ink-3)]">
                {rangeLabel(labelRange ?? query.range)}
              </span>
            ) : null}
          </p>
          <p data-testid="insights-freshness" className="m-0 text-[var(--sf-ink-3)]">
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

        <AnalyticsFilters
          query={query}
          options={options}
          scope={scope}
          onApply={applyNextQuery}
          onReset={clearFilters}
          busy={loading || updating}
        />

        {analyzeNote ? (
          <p data-testid="url-issues" role="status" className={NOTE}>
            {analyzeNote}
          </p>
        ) : null}

        {!canDrilldown ? (
          <p data-testid="author-scope-note" role="status" className={NOTE}>
            当前为作者权限：可查看总览指标、趋势与公开排行；地区 / 设备交叉筛选、对象下钻与 CSV 导出仅管理员可用。
          </p>
        ) : null}
      </header>

      {updating ? (
        <p data-testid="insights-updating" role="status" className={NOTE}>
          更新中：正在按新条件取数，当前仍显示上一份结果。
        </p>
      ) : null}

      {overview && overviewError ? (
        <div
          role="alert"
          data-testid="insights-stale"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 text-xs text-[var(--sf-ink-2)]"
        >
          <span>{analyticsErrorText(overviewError)} 以下为上一次成功获取的聚合数据，可能不是最新。</span>
          <button type="button" onClick={retryOverview} className={BUTTON}>
            重试刷新
          </button>
        </div>
      ) : null}

      {loading ? (
        <MetricsSkeleton />
      ) : overview ? (
        <MetricReadouts
          metrics={overview.metrics}
          compare={overview.compare}
          coverage={overview.coverage}
          range={dataRange}
          compareEnabled={query.compare}
        />
      ) : (
        <section
          role="alert"
          data-testid="overview-error"
          className={`${PANEL} flex flex-wrap items-center justify-between gap-3 p-5`}
        >
          <p className="m-0 text-sm text-[var(--sf-ink-2)]">{sectionUnavailableText('views')}</p>
          <button type="button" onClick={retryOverview} className={BUTTON}>
            重试浏览数据
          </button>
        </section>
      )}

      {viewsUnavailable ? (
        <p role="status" data-testid="views-unavailable" className={NOTE}>
          浏览指标不可用：{sectionUnavailableText('views')}
        </p>
      ) : null}
      {interactionsUnavailable ? (
        <p role="status" data-testid="interactions-unavailable" className={NOTE}>
          互动指标不可用：{sectionUnavailableText('interactions')}（浏览、趋势与排行不受影响）
        </p>
      ) : null}

      {loading ? (
        <TrendSkeleton />
      ) : (
        <TrendPanel
          series={overview?.series ?? []}
          compareSeries={compareSeries}
          coverage={coverage}
          // 与地址栏的环比开关一致（admin canonical 显式 compare=1/0）：
          // 关闭时趋势卡说「环比已关闭」，不把主动关闭误报成「暂无可比历史」。
          compareEnabled={query.compare}
          loading={updating}
          error={errorOnly ? overviewError : null}
          onRetry={retryOverview}
        />
      )}

      {canDrilldown ? (
        <DrilldownSection
          query={query}
          drilldown={drilldown}
          drilldownActive={drilldownActive}
          status={drilldownStatus}
          error={drilldownError}
          onActivate={() => activateDrilldown()}
          onDimension={setDimension}
          onSelect={selectDimensionObject}
          onPage={setPage}
          onFilter={setFilter}
          onBack={backToDimensionList}
          onExit={deactivateDrilldown}
          onRetry={retryDrilldown}
        />
      ) : null}

      {/* 导出只对 admin / super_admin 挂载；面板自己只信 URL query，
          不复用上面的 overview / drilldown 分页结果。`coverageRange` 是产生
          coverage 的 overview 查询范围：加载新范围时它仍是旧值，面板据此拒绝
          「新 range + 旧窗口」，导出窗口最终以服务端 CSV 为准。 */}
      {canDrilldown ? (
        <ExportPanel query={query} coverage={coverage} coverageRange={dataRange ?? null} />
      ) : null}

      {loading ? (
        <RankingsSkeleton />
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
          <RankedBreakdown
            title="热门内容"
            caption="仅统计已发布文章的当前标题与浏览量；已下架文章不公开标题，也不提供下钻入口。"
            items={postItems}
            onSelect={selectRankingFilter('postId')}
            emptyText={viewsUnavailable ? sectionUnavailableText('views') : '当前范围暂无内容数据'}
          />
          <RankedBreakdown
            title="访问来源"
            caption="来源按 origin 聚合，不含完整 URL、查询参数或引荐页面正文。"
            items={referrerItems}
            onSelect={selectRankingFilter('referrerOrigin')}
            emptyText={viewsUnavailable ? sectionUnavailableText('views') : '当前范围暂无来源数据'}
          />
          <RankedBreakdown
            title="国家 / 地区热度"
            caption="公开统计只提供热度档位，不含国家级精确计数；管理员可在下钻中查看精确聚合。"
            items={countryItems}
            onSelect={canDrilldown ? selectRankingFilter('country') : undefined}
            emptyText="当前范围暂无地理数据"
          />
          {canDrilldown ? (
            <RankedBreakdown
              title="设备分布"
              caption="设备维度包含已识别的 bot；管理员可将其作为交叉筛选继续下钻。"
              items={deviceItems}
              onSelect={selectRankingFilter('device')}
              emptyText="当前范围暂无设备数据"
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

export default function InsightsDashboard() {
  const { role, isLoading } = useAdminAuth();
  // 管理能力按角色决定 scope：author 走 public（服务端也只会给公开聚合），
  // admin / super_admin 才使用 admin scope（canonical compare=1/0、交叉筛选、下钻）。
  const canDrilldown = rankOf(role) >= ROLE_RANK.admin;
  const scope: AnalyticsScope = canDrilldown ? 'admin' : 'public';

  if (isLoading) return <WorkbenchSkeleton />;
  return <InsightsWorkbench key={scope} scope={scope} canDrilldown={canDrilldown} />;
}
