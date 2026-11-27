import React, { useId, useMemo } from 'react';

import { analyticsErrorText, detailText, rangeLabel } from '../../../lib/analytics/format';
import {
  ANALYTICS_FILTER_NAMES,
  type AnalyticsDimension,
  type AnalyticsDrilldown,
  type AnalyticsError,
  type AnalyticsFilterName,
  type AnalyticsQueryState,
  type AnalyticsSectionStatus,
} from '../../../lib/analytics/types';
import RankedBreakdown, { type RankedBreakdownItem } from '../../stats/RankedBreakdown';
import TrendPanel from '../../stats/TrendPanel';
import {
  DEVICE_LABELS,
  DIMENSION_LABELS,
  UNAVAILABLE_BUCKET,
  UNAVAILABLE_LABEL,
} from './DimensionExplorer';

/**
 * 维度对象详情（计划 Task 10 / 设计 §3.3、§9.1）。
 *
 * 文章 / 来源 / 国家地区 / 设备共用同一个详情框架：
 * - 对象标题、当前筛选与时间窗口；
 * - 单对象趋势与对比（复用 TrendPanel，含等价数据表）；
 * - 关联维度分布（点击继续交叉筛选：文章 → 国家 → 设备 是同一个过滤模型，
 *   绝不在浏览器拼接不同窗口的数据）；
 * - 返回上级按钮：退出该对象的详情上下文。
 *
 * 诚实性约束：
 * - 只有 `published` 且有 slug 的文章才渲染 `/posts/<slug>` 链接；`unavailable`
 *   合并桶固定显示「已下架文章」，即便 DTO 里带了标题也不显示，更不生成链接；
 * - 关联国家分布只显示热度档位，不显示精确计数（与公开口径一致）；
 * - `POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW` 是能力说明，不是错误：
 *   不显示重试按钮，也不显示任何伪造的环比百分比；
 * - step-up 403 只解释「需要重新验证」，不自动重试、也不生成可循环点击的重试按钮；
 *   URL 由 hook 保留，重验通过后即可在同一链接继续。
 */

const PANEL = 'min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const NOTE =
  'm-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-[11px] leading-relaxed text-[var(--sf-ink-2)]';
const BUTTON =
  'min-h-9 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 font-mono text-[11px] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';

export const FILTER_LABELS: Record<AnalyticsFilterName, string> = {
  postId: '文章',
  path: '页面',
  referrerOrigin: '来源',
  country: '国家/地区',
  region: '地区',
  device: '设备',
};

/** 每个维度用来表达「当前选中对象」的筛选键。 */
export const DIMENSION_OBJECT_FILTER: Record<AnalyticsDimension, AnalyticsFilterName> = {
  post: 'postId',
  path: 'path',
  referrer: 'referrerOrigin',
  country: 'country',
  region: 'region',
  device: 'device',
};

export interface DrilldownObject {
  name: AnalyticsFilterName;
  value: string;
  label: string;
  /** 仅「已发布且有 slug」的文章有站内链接；其它对象没有。 */
  href: string | null;
  /** 不可下钻 / 不可展示的合并桶（已下架文章）。 */
  unavailable: boolean;
  /** 标题状态说明：已下架桶 / 未验证 / 加载中，绝不猜标题。 */
  note: string;
}

function objectFilterName(query: AnalyticsQueryState): AnalyticsFilterName {
  const dimension = query.dimension ?? 'post';
  // country 维度下，region（country|code 汇总键）是更具体的对象。
  if (dimension === 'country' && query.filters.region) return 'region';
  return DIMENSION_OBJECT_FILTER[dimension];
}

/**
 * 由 URL 里的对象筛选 + 服务端 DTO 推导对象标题。
 *
 * 绝不用筛选值本身当标题：post 的 key 是内部 id，标题只能来自服务端
 * `topPosts`，且只有非空 slug 才认为文章仍可打开。
 */
export function resolveDrilldownObject(
  query: AnalyticsQueryState,
  drilldown: AnalyticsDrilldown | null,
): DrilldownObject | null {
  const name = objectFilterName(query);
  const value = query.filters[name];
  if (typeof value !== 'string' || !value) return null;

  if (name === 'postId') {
    if (value === UNAVAILABLE_BUCKET) {
      return {
        name,
        value,
        label: UNAVAILABLE_LABEL,
        href: null,
        unavailable: true,
        note: '已下架 / 已删除文章只保留历史聚合，不公开标题，也不提供站内跳转。',
      };
    }
    const post = drilldown?.topPosts?.find((entry) => entry.key === value);
    if (!post) {
      // 没有服务端确认的已发布文章：既不回显内部 id，也不猜标题，更不链接。
      if (!drilldown) {
        return {
          name,
          value,
          label: '文章对象',
          href: null,
          unavailable: true,
          note: '正在等待服务端确认该对象是否仍为已发布文章；标题暂不显示。',
        };
      }
      return {
        name,
        value,
        label: '文章（当前窗口没有已发布匹配）',
        href: null,
        unavailable: true,
        note: '当前窗口没有可验证的已发布文章：不显示标题，也不提供跳转。',
      };
    }
    const href = post.slug ? `/posts/${post.slug}` : null;
    return {
      name,
      value,
      label: post.title || (href ? post.slug : UNAVAILABLE_LABEL),
      href,
      unavailable: href === null,
      note: href
        ? '已发布文章：标题来自服务端已发布索引，可打开站内原文。'
        : '已下架 / 已删除文章只保留历史聚合，不公开标题，也不提供站内跳转。',
    };
  }

  if (name === 'device') {
    return {
      name,
      value,
      label: DEVICE_LABELS[value] ?? value,
      href: null,
      unavailable: false,
      note: '设备维度包含已识别的 bot，不是真实人类设备占比。',
    };
  }
  return { name, value, label: value, href: null, unavailable: false, note: '' };
}

function windowLabel(drilldown: AnalyticsDrilldown | null): string {
  const coverage = drilldown?.coverage;
  if (!coverage?.windowStartDay || !coverage?.metricEndDay) return '窗口不可用';
  return `${coverage.windowStartDay} 至 ${coverage.metricEndDay}`;
}

function isCapability(detail: string | null | undefined): boolean {
  return detail === 'POLICY_LIMITED' || detail === 'CROSS_FILTER_REQUIRES_RAW';
}

function capabilityNote(detail: string): string {
  const base = detailText(detail);
  if (detail === 'CROSS_FILTER_REQUIRES_RAW') {
    return `${base}。交叉筛选所需的上一周期已早于原始事件保留边界，因此不提供环比；这是能力边界，不是加载失败，也不需要重试。`;
  }
  return `${base}。近 1 年 / 全部历史只提供汇总趋势与单维度排行；这是能力边界，不是加载失败，也不需要重试。`;
}

export interface DrilldownPanelProps {
  query: AnalyticsQueryState;
  drilldown: AnalyticsDrilldown | null;
  status?: AnalyticsSectionStatus;
  error?: AnalyticsError | null;
  onFilter: (name: AnalyticsFilterName, value: string | null) => void;
  onBack: () => void;
  onRetry?: () => void;
}

interface DistributionEntry {
  dimension: AnalyticsDimension;
  title: string;
  caption: string;
  emptyText: string;
  items: RankedBreakdownItem[];
  onSelect: (key: string) => void;
}

export default function DrilldownPanel({
  query,
  drilldown,
  status = 'ready',
  error = null,
  onFilter,
  onBack,
  onRetry,
}: DrilldownPanelProps) {
  const uid = useId();
  const headingId = `${uid}-heading`;
  const dimension = query.dimension ?? 'post';
  const object = useMemo(() => resolveDrilldownObject(query, drilldown), [query, drilldown]);
  const detail = drilldown?.coverage?.detail ?? null;
  const capability = isCapability(detail) ? capabilityNote(detail as string) : '';
  const stepUp = error?.code === 'ADMIN_STEP_UP_REQUIRED';
  const busy = status === 'loading';
  const hasTrend = Array.isArray(drilldown?.series) && (drilldown?.series.length ?? 0) > 0;

  const activeFilters = useMemo(
    () =>
      ANALYTICS_FILTER_NAMES.filter((name) => {
        const value = query.filters[name];
        return typeof value === 'string' && value.length > 0;
      }).map((name) => `${FILTER_LABELS[name]}：${query.filters[name]}`),
    [query.filters],
  );

  const distributions = useMemo<DistributionEntry[]>(() => {
    if (!drilldown) return [];
    const entries: DistributionEntry[] = [];

    if (dimension !== 'post' || query.filters.postId === undefined) {
      const posts = (drilldown.topPosts ?? [])
        // 已下架文章是合并桶，没有单一对象可继续下钻。
        .filter((post) => post.key !== UNAVAILABLE_BUCKET)
        .map((post) => ({
          key: post.key,
          label: post.title || post.slug || UNAVAILABLE_LABEL,
          value: post.views,
          secondary: post.visitorDays,
        }));
      entries.push({
        dimension: 'post',
        title: '内容分布',
        caption: '点击文章继续按它筛选；已下架文章合并桶不提供下钻，也不公开标题。',
        emptyText: '当前筛选下暂无内容数据',
        items: posts,
        onSelect: (key) => onFilter('postId', key),
      });
    }

    if (dimension !== 'referrer') {
      entries.push({
        dimension: 'referrer',
        title: '来源分布',
        caption: '来源按 origin 聚合，不含完整 URL、查询参数或引荐页面正文。',
        emptyText: '当前筛选下暂无来源数据',
        items: (drilldown.topReferrers ?? []).map((referrer) => ({
          key: referrer.key,
          label: referrer.key,
          value: referrer.views,
        })),
        onSelect: (key) => onFilter('referrerOrigin', key),
      });
    }

    if (dimension !== 'country' && dimension !== 'region') {
      entries.push({
        dimension: 'country',
        title: '国家 / 地区分布',
        caption: '公开统计只提供热度档位，不含国家级精确计数；点击国家继续交叉筛选。',
        emptyText: '当前筛选下暂无地理数据',
        items: (drilldown.countries ?? []).map((country) => ({
          key: country.key,
          label: country.key,
          level: country.level,
        })),
        onSelect: (key) => onFilter('country', key),
      });
    }

    if (dimension !== 'device' && Array.isArray(drilldown.topDevices)) {
      entries.push({
        dimension: 'device',
        title: '设备分布',
        caption: '设备维度包含已识别的 bot；点击设备继续交叉筛选。',
        emptyText: '当前筛选下暂无设备数据',
        items: drilldown.topDevices.map((device) => ({
          key: device.key,
          label: DEVICE_LABELS[device.key] ?? device.key,
          value: device.views,
        })),
        onSelect: (key) => onFilter('device', key),
      });
    }

    return entries;
  }, [dimension, drilldown, onFilter, query.filters.postId]);

  if (!object) return null;

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={busy}
      data-testid="drilldown-panel"
      data-dimension={dimension}
      data-unavailable={object.unavailable ? 'true' : 'false'}
      className={PANEL}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--sf-line)] px-3 py-2">
        <h3 id={headingId} className="text-[13px] font-semibold tracking-tight text-[var(--sf-ink)]">
          维度详情
        </h3>
        <span className="font-mono text-[10px] tracking-[0.14em] text-[var(--sf-ink-3)]">
          {DIMENSION_LABELS[dimension] ?? dimension}
        </span>
        <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
        <button type="button" onClick={onBack} data-testid="drilldown-back" className={BUTTON}>
          返回上级
        </button>
      </div>

      <div className="space-y-3 px-3 py-2.5">
        <div className="space-y-1">
          <p data-testid="drilldown-object" className="m-0 flex flex-wrap items-baseline gap-2 text-sm">
            {object.href ? (
              <a
                href={object.href}
                className="min-w-0 truncate font-semibold text-[var(--sf-ink)] underline decoration-[var(--sf-line-strong)] underline-offset-2 transition-colors hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
              >
                {object.label}
              </a>
            ) : (
              <span className="min-w-0 truncate font-semibold text-[var(--sf-ink)]">{object.label}</span>
            )}
            {object.unavailable ? (
              <span className="rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--sf-ink-3)]">
                不可下钻 / 不公开标题
              </span>
            ) : (
              <span className="rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--sf-ink-3)]">
                已发布
              </span>
            )}
          </p>
          <p data-testid="drilldown-context" className="m-0 text-[11px] leading-relaxed text-[var(--sf-ink-2)]">
            {rangeLabel(query.range)} · {windowLabel(drilldown)}
            {activeFilters.length > 0 ? ` · 当前筛选：${activeFilters.join('；')}` : ' · 当前筛选：无'}
          </p>
          {object.note ? (
            <p className="m-0 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">{object.note}</p>
          ) : null}
        </div>

        {capability ? (
          <p role="status" data-testid="drilldown-capability" className={NOTE}>
            {capability}
          </p>
        ) : null}

        {error && !capability ? (
          <div
            role="alert"
            data-testid="drilldown-error"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 text-xs text-[var(--sf-ink-2)]"
          >
            <span>
              {analyticsErrorText(error)}
              {stepUp ? '（本页筛选已保留，重新验证后可继续；不会自动重试）' : ''}
            </span>
            {!stepUp && onRetry ? (
              <button type="button" onClick={onRetry} className={BUTTON}>
                重试下钻聚合
              </button>
            ) : null}
          </div>
        ) : null}

        {hasTrend ? (
          <TrendPanel
            series={drilldown?.series ?? []}
            compareSeries={drilldown?.previousSeries ?? undefined}
            coverage={drilldown?.coverage ?? null}
            compareEnabled={query.compare}
            loading={busy}
            error={null}
            onRetry={onRetry}
          />
        ) : null}

        {distributions.length > 0 ? (
          <div data-testid="drilldown-distributions" className="grid min-w-0 gap-2 lg:grid-cols-3">
            {distributions.map((entry) => (
              <RankedBreakdown
                key={entry.dimension}
                title={entry.title}
                caption={entry.caption}
                emptyText={entry.emptyText}
                items={entry.items}
                onSelect={entry.onSelect}
              />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
