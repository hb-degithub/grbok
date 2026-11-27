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
  'm-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-caption leading-relaxed text-[var(--sf-ink-2)]';
const BUTTON =
  'min-h-9 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';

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
  /**
   * 只有文章对象才有状态徽标（已发布 / 已下架 / 无法确认 / 更新中）；
   * 非文章对象没有「已发布」这个概念，徽标为 null。
   */
  badge: string | null;
  /** 当前窗口没有该对象的可用聚合：既不能确认标题，也不能据此断言文章下架。 */
  unconfirmed?: boolean;
  /** 标题状态说明：已下架桶 / 未验证 / 加载中，绝不猜标题。 */
  note: string;
}

export interface ResolveDrilldownObjectOptions {
  /**
   * 面板正在等新响应（`status === 'loading'`）却仍持有上一份数据：
   * 这时的标题/链接没有本次响应背书，只能显示「更新中」。
   */
  provisional?: boolean;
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
 * `topPosts`。`topPosts` 是排行/受限窗口的切片，**它没返回某个 key 不等于
 * 文章已下架**，尤其当 `coverage.detail` 是能力边界或 `availability.views=false`
 * 时更无法确认：这种情形只说「当前窗口无该对象可用聚合，无法确认标题/链接」，
 * 绝不声称「没有已发布匹配 / 已下架 / 不公开标题」。
 */
export function resolveDrilldownObject(
  query: AnalyticsQueryState,
  drilldown: AnalyticsDrilldown | null,
  options: ResolveDrilldownObjectOptions = {},
): DrilldownObject | null {
  const name = objectFilterName(query);
  const value = query.filters[name];
  if (typeof value !== 'string' || !value) return null;
  const provisional = options.provisional === true;

  if (name === 'postId') {
    if (value === UNAVAILABLE_BUCKET) {
      return {
        name,
        value,
        label: UNAVAILABLE_LABEL,
        href: null,
        unavailable: true,
        badge: '已下架 · 不公开标题',
        note: '已下架 / 已删除文章只保留历史聚合，不公开标题，也不提供站内跳转。',
      };
    }
    const post = drilldown?.topPosts?.find((entry) => entry.key === value);
    if (!post) {
      return {
        name,
        value,
        label: '文章对象',
        href: null,
        unavailable: false,
        unconfirmed: true,
        badge: provisional ? '更新中' : '无法确认',
        note: provisional
          ? '正在等待本次响应确认该对象；标题与链接以服务端返回的已发布索引为准。'
          : '当前窗口没有该对象的可用聚合数据，无法确认标题与链接。',
      };
    }
    if (provisional) {
      // M8：上一份数据可能仍属于切换前的对象，标题绝不能配上旧数据继续展示。
      return {
        name,
        value,
        label: '文章对象',
        href: null,
        unavailable: false,
        unconfirmed: true,
        badge: '更新中',
        note: '正在按当前对象取数；标题与链接以服务端返回的已发布索引为准。',
      };
    }
    const href = post.slug ? `/posts/${post.slug}` : null;
    return {
      name,
      value,
      label: post.title || (href ? post.slug : '文章对象'),
      href,
      unavailable: false,
      badge: href ? '已发布' : '无站内链接',
      note: href
        ? '已发布文章：标题来自服务端已发布索引，可打开站内原文。'
        : '服务端没有返回该文章的站内 slug：保留标题与聚合，但不提供跳转。',
    };
  }

  if (name === 'device') {
    return {
      name,
      value,
      label: DEVICE_LABELS[value] ?? value,
      href: null,
      unavailable: false,
      badge: null,
      note: '设备维度包含已识别的 bot，不是真实人类设备占比。',
    };
  }
  return { name, value, label: value, href: null, unavailable: false, badge: null, note: '' };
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
  const detail = drilldown?.coverage?.detail ?? null;
  const capability = isCapability(detail) ? capabilityNote(detail as string) : '';
  const stepUp = error?.code === 'ADMIN_STEP_UP_REQUIRED';
  const busy = status === 'loading';
  // 加载中仍持有上一份数据：标题/链接尚未被本次响应确认（M8）。
  const provisional = busy && drilldown !== null;
  const object = useMemo(
    () => resolveDrilldownObject(query, drilldown, { provisional }),
    [query, drilldown, provisional],
  );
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
          // 服务端没返回标题时只说「未返回标题」，不推断为已下架。
          label: post.title || post.slug || '未返回标题的文章',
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
      data-unconfirmed={object.unconfirmed ? 'true' : 'false'}
      data-provisional={provisional ? 'true' : 'false'}
      className={PANEL}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--sf-line)] px-3 py-2">
        <h3 id={headingId} className="text-label font-semibold tracking-tight text-[var(--sf-ink)]">
          维度详情
        </h3>
        <span className="font-mono text-caption tracking-[0.14em] text-[var(--sf-ink-3)]">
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
            {object.badge ? (
              <span className="rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-caption text-[var(--sf-ink-3)]">
                {object.badge}
              </span>
            ) : null}
          </p>
          <p data-testid="drilldown-context" className="m-0 text-caption leading-relaxed text-[var(--sf-ink-2)]">
            {rangeLabel(query.range)} · {windowLabel(drilldown)}
            {activeFilters.length > 0 ? ` · 当前筛选：${activeFilters.join('；')}` : ' · 当前筛选：无'}
          </p>
          {object.note ? (
            <p className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]">{object.note}</p>
          ) : null}
        </div>

        {busy ? (
          <p role="status" data-testid="drilldown-updating" className={NOTE}>
            更新中：正在按当前对象重新取数；标题、趋势与关联分布会在响应后更新。
          </p>
        ) : null}

        {/*
          错误优先于「上一次成功结果」的能力说明：403 step-up 过期 / 网络失败时，
          旧响应里的 `coverage.detail` 不能代表当前请求，必须让错误可见。
        */}
        {error ? (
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

        {capability ? (
          <p role="status" data-testid="drilldown-capability" className={NOTE}>
            {error ? `上一次成功结果的能力说明：${capability}` : capability}
          </p>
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
