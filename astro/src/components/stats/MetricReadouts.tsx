import React, { useId } from 'react';
import {
  compareText,
  coverageText,
  formatMetricOf,
  metricCaption,
  metricLabel,
  type MetricKey,
} from '../../lib/analytics/format';
import type {
  AnalyticsCompare,
  AnalyticsCoverage,
  AnalyticsMetrics,
  AnalyticsRange,
} from '../../lib/analytics/types';

/**
 * 观测站核心指标卡（设计 §4.1 / §7）。
 *
 * 每个数字都带自己的口径说明，避免把「窗口内事件数」说成「全站总访问」：
 * - `近 N 天浏览量`：含已识别 bot，不是真实人类阅读；
 * - `访客·日`：每日匿名标识去重后求和，不是跨天独立访客；
 * - `日均浏览（含今天）`：分母是窗口自然日数，含尚未结束的今天；
 * - `当前有效互动`：不可用时显示「—」，绝不用 0 冒充。
 *
 * 不使用 CountUp 之类的入场动画：SSR 会先渲染 0 再跳到真实值（既是错误
 * 信息也是 CLS 来源），且在减少动态效果下还需要额外分支。数字直接呈现
 * 真值，`tabular-nums` 保证等宽，不做「看起来在动」的伪装。
 *
 * 标题 id 用 `useId`：同一页面可能同时存在公开与后台两套指标卡，
 * 固定 id 会造成 `aria-labelledby` 指向重复元素。
 */

export interface MetricReadoutsProps {
  metrics: AnalyticsMetrics;
  compare?: AnalyticsCompare | null;
  coverage?: AnalyticsCoverage | null;
  /** 已知范围时优先使用（如 `30d`）；缺省时从 coverage 的窗口推导「近 N 天」。 */
  range?: AnalyticsRange | string;
  /**
   * 环比开关（`useAnalytics().query.compare`）。缺省 `true`：只有显式关闭时
   * 才把「暂无可比历史」换成「环比已关闭」，否则会把用户主动关闭误报成缺历史。
   */
  compareEnabled?: boolean;
}

const DAY_MS = 86_400_000;

/** 窗口自然日数：coverage.windowStartDay → metricEndDay（含首尾）。 */
function windowDays(coverage: AnalyticsCoverage | null | undefined): number | null {
  if (!coverage?.windowStartDay || !coverage?.metricEndDay) return null;
  const start = Date.parse(`${coverage.windowStartDay}T00:00:00Z`);
  const end = Date.parse(`${coverage.metricEndDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.round((end - start) / DAY_MS) + 1;
}

/** 浏览量标题优先用已知 range；否则从真实窗口推导。 */
function pageViewsLabel(range: string | undefined, coverage: AnalyticsCoverage | null | undefined): string {
  if (range) return metricLabel('pageViews', range);
  const days = windowDays(coverage);
  return days ? `近 ${days} 天浏览量` : metricLabel('pageViews');
}

interface Readout {
  key: Extract<MetricKey, 'pageViews' | 'visitorDays' | 'averageDaily' | 'interactions'>;
  label: string;
  value: string;
}

export default function MetricReadouts({
  metrics,
  compare,
  coverage,
  range,
  compareEnabled = true,
}: MetricReadoutsProps) {
  const headingId = useId();
  const readouts: Readout[] = [
    { key: 'pageViews', label: pageViewsLabel(range, coverage), value: formatMetricOf(metrics, 'pageViews') },
    { key: 'visitorDays', label: metricLabel('visitorDays'), value: formatMetricOf(metrics, 'visitorDays') },
    { key: 'averageDaily', label: metricLabel('averageDaily'), value: formatMetricOf(metrics, 'averageDaily') },
    { key: 'interactions', label: metricLabel('interactions'), value: formatMetricOf(metrics, 'interactions') },
  ];

  return (
    <section data-testid="metric-readouts" aria-labelledby={headingId} className="space-y-2">
      <h3 id={headingId} className="sr-only">
        核心指标
      </h3>

      <dl className="m-0 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {readouts.map((readout) => (
          <div
            key={readout.key}
            className="relative overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5 transition-colors hover:border-[var(--sf-line-strong)]"
          >
            <span className="absolute left-0 top-0 h-px w-10 bg-[var(--sf-accent)]" aria-hidden="true" />
            <dt className="m-0 font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">
              {readout.label}
            </dt>
            <dd
              data-testid={`metric-value-${readout.key}`}
              className="m-0 mt-2 font-mono text-3xl font-bold leading-none tracking-tight text-[var(--sf-ink)] tabular-nums"
            >
              {readout.value}
            </dd>
            <dd className="m-0 mt-2 text-caption leading-relaxed text-[var(--sf-ink-3)]">
              {metricCaption(readout.key)}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-caption text-[var(--sf-ink-3)]">
        <p data-testid="metric-compare" className="m-0 text-[var(--sf-ink-2)]">
          {compareText(compare, { enabled: compareEnabled })}
        </p>
        <p data-testid="metric-coverage" className="m-0">
          {coverageText(coverage)}
          {coverage?.mode === 'mixed-daily' || coverage?.mode === 'rollup' ? ' · 日汇总口径' : ''}
        </p>
      </div>

      <p data-testid="metric-note" className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]">
        浏览量包含已识别的 bot，不代表真实人类阅读量。内容互动分（累计）= 文章累计阅读 + 文章反应 × 3 +
        当前有效评论 × 5，是独立指标，不随时间筛选变化；窗口内「当前有效互动」不能与累计分相加。
      </p>
    </section>
  );
}
