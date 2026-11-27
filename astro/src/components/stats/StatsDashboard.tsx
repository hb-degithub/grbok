import React, { useMemo } from 'react';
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
 * 说明（契约缺口，已在 Task 8 报告中记录）：`/api/analytics/overview` 只返回
 * 上一周期日均（`compare.baseline/delta`）与窗口边界，**没有逐日上一周期序列**，
 * 因此趋势卡不绘制对比虚线（TrendPanel 会给出「没有可用的上一周期数据」），
 * 环比只在指标卡的完整日日均口径里呈现。这里绝不拿别的数据源拼一条假虚线。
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
  'min-h-11 rounded-[3px] border px-3 py-1.5 font-mono text-[11px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';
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
            className="flex items-center justify-center rounded-[3px] border border-[var(--sf-line-soft)]"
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

  const range = query.range;
  const monthly = range === '1y' || range === 'all';
  const loading = overview === null && overviewStatus !== 'error';
  const errorOnly = overview === null && overviewStatus === 'error';
  const coverage = overview?.coverage ?? null;

  const viewsUnavailable = overview?.availability?.views === false;
  const interactionsUnavailable = overview?.availability?.interactions === false;

  const geoStatus = (() => {
    if (errorOnly) return 'error';
    const status = overview?.geo?.status;
    return typeof status === 'string' && GEO_STATUSES.has(status) ? status : 'ready';
  })();

  const generated = overview ? formatGeneratedAt(overview.meta?.generatedAt, coverage?.timezone) : null;
  const windowLabel = windowLabelOf(overview) ?? (loading ? '加载中…' : '窗口不可用');
  const ignored = ignoredParamNames(urlIssues);
  const capabilityNote = coverage ? detailText(coverage.detail) : '';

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

  const viewsEmptyText = viewsUnavailable
    ? sectionUnavailableText('views')
    : '当前范围暂无内容数据';

  return (
    <div
      data-testid="observatory"
      data-range={range}
      aria-busy={loading}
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
            const active = option === range;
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
          <p className="m-0 text-[11px] leading-relaxed text-[var(--sf-ink-3)]">
            近 1 年与全部历史按月汇总，只提供总量与趋势；公开页不提供下钻、地区或设备明细。
          </p>
        ) : null}

        {ignored.length > 0 ? (
          <p
            data-testid="url-issues"
            role="status"
            className="m-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-[11px] leading-relaxed text-[var(--sf-ink-2)]"
          >
            已忽略链接中不适用的参数：{ignored.join('、')}（公开统计不支持管理筛选、分页与下钻）。
          </p>
        ) : null}

        {capabilityNote ? (
          <p role="status" className="m-0 text-[11px] leading-relaxed text-[var(--sf-ink-3)]">
            {capabilityNote}
          </p>
        ) : null}
      </header>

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
          range={range}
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

      {viewsUnavailable ? (
        <p data-testid="views-unavailable" role="status" className="m-0 text-[11px] text-[var(--sf-ink-2)]">
          {sectionUnavailableText('views')}
        </p>
      ) : null}
      {interactionsUnavailable ? (
        <p
          data-testid="interactions-unavailable"
          role="status"
          className="m-0 text-[11px] text-[var(--sf-ink-2)]"
        >
          {sectionUnavailableText('interactions')}
        </p>
      ) : null}

      {/* 2. 浏览趋势（图表懒加载 + 等价数据表） */}
      {loading ? (
        <TrendSkeleton />
      ) : (
        <TrendPanel
          series={overview?.series ?? []}
          coverage={coverage}
          loading={overviewStatus === 'loading'}
          error={errorOnly ? overviewError : null}
          onRetry={retryOverview}
        />
      )}

      {/* 公开契约没有逐日上一周期序列：明确解释为什么趋势卡没有虚线。 */}
      {overview?.compare?.available ? (
        <p data-testid="compare-note" className="m-0 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">
          环比基线来自服务端上一完整周期的日均（见上方指标卡）；公开接口不返回逐日的上一周期序列，
          因此趋势卡不绘制对比虚线，也不跨数据源拼一条近似曲线。
        </p>
      ) : null}

      {/* 3. 全球足迹：地图 + 国家 / 地区热度排行，四种状态都保留区块 */}
      {loading ? (
        <GeoSkeleton />
      ) : (
        <GeoObservatory
          countries={overview?.countries ?? []}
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
        className="m-0 text-[10px] leading-relaxed text-[var(--sf-ink-3)]"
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
            <div className="mt-2 font-mono text-[10px] uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">{readout.label}</div>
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
                  className="fill-[var(--sf-accent)] opacity-70 transition-opacity hover:opacity-100 focus:opacity-100 focus:outline-none"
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
                <span className="w-5 shrink-0 text-right font-mono text-[11px] text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                <a href={safeHref(p.path)} className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)] no-underline transition-colors hover:text-[var(--sf-accent-ink)]">{p.path}</a>
                <span className="shrink-0 font-mono text-[11px] text-[var(--sf-ink-3)] tabular-nums">{p.views}</span>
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
                <span className="w-5 shrink-0 text-right font-mono text-[11px] text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)]">{r.referrer}</span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--sf-ink-3)] tabular-nums">{r.views}</span>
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
                <p className="mt-3 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">
                  地图仅展示可识别区域，其余国家 / 地区计入排行。
                </p>
              )}
            </div>
            {/* 排名 */}
            <div className="min-w-0 border-t border-[var(--sf-line-soft)] pt-5 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-2">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h4 className="text-xs font-semibold text-[var(--sf-ink-2)]">热度排行</h4>
                <span className="font-mono text-[9px] tracking-wider text-[var(--sf-ink-3)]">TOP 10</span>
              </div>
              <p className="mb-5 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">仅展示热度等级，不含精确访问量。</p>
              <div className="space-y-5" data-testid="geo-ranking">
                {geoEntries.slice(0, 10).map((c, i) => (
                  <div key={c.country} className="flex items-center gap-3">
                    <span className="w-5 shrink-0 text-right font-mono text-[11px] text-[var(--sf-ink-3)] tabular-nums">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-[var(--sf-ink)]">{c.name}</span>
                        <span className="shrink-0 rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--sf-ink-2)]">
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
              <span key={c.category} className="inline-flex items-center rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-2.5 py-1 text-[11px] text-[var(--sf-ink-2)]">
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
