import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { analyticsErrorText, formatNumber, rangeLabel } from '../../../lib/analytics/format';
import {
  ANALYTICS_FILTER_NAMES,
  DEFAULT_ADMIN_DIMENSION,
  MAX_EXPORT_ROWS,
  type AnalyticsCoverage,
  type AnalyticsDimension,
  type AnalyticsError,
  type AnalyticsFilterName,
  type AnalyticsQueryState,
} from '../../../lib/analytics/types';
import { clearAdminStepUp, readAdminStepUp } from '../../../lib/admin-step-up';
import { notifyStepUpExpired } from '../../../lib/step-up-recovery';
import {
  analyticsService,
  toAnalyticsRequestError,
} from '../../../lib/services/analyticsService';

/**
 * 后台安全 CSV 导出（计划 Task 11 / 设计 §3.2、§6.2、§8）。
 *
 * 只渲染在 admin / super_admin 工作台（页面层负责门禁）。组件本身不做权限判断，
 * 因为它拿不到可信角色；由 InsightsDashboard 的 `canDrilldown` 决定挂载。
 *
 * 诚实性 / 安全约束：
 * - **导出是独立查询**：只使用当前 range / filters / dimension，绝不复用页面上
 *   overview / drilldown 的分页数据，也不把它们的 items 当作导出全量；
 * - **不是「总行数」**：面板最多展示服务端 `X-Exported-Rows` 的真实值，
 *   响应头缺失时显示「不可用」，绝不写 0；导出前的 `MAX_EXPORT_ROWS` 只是上限；
 * - **step-up 前置**：本地无有效 step-up 时一个请求都不发；服务端 403
 *   `ADMIN_STEP_UP_REQUIRED` 只通知现有重验模态，保留查询，不自动重试；
 * - **不泄漏旧下载**：筛选 / 范围 / 维度变化会中止进行中的请求并清空上一份
 *   文件名、行数与时间；权限被移除时组件卸载，副作用同样中止；
 * - **1y / all**：对象明细在服务端是 `POLICY_LIMITED`。若返回 0 行，UI 明确
 *   标记「历史导出受限」，绝不把空文件说成成功；
 * - 下载 Blob 与 revoke 由 `analyticsService.exportCsv` 完成，测试锁定该链路。
 */

const PANEL = 'min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const NOTE =
  'm-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-[11px] leading-relaxed text-[var(--sf-ink-2)]';
const BUTTON =
  'min-h-9 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 font-mono text-[11px] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';

const DIMENSION_LABELS: Record<AnalyticsDimension, string> = {
  post: '文章',
  path: '页面',
  referrer: '来源',
  country: '国家/地区',
  region: '地区',
  device: '设备',
};

const FILTER_LABELS: Record<AnalyticsFilterName, string> = {
  postId: '文章',
  path: '页面',
  referrerOrigin: '来源',
  country: '国家/地区',
  region: '地区',
  device: '设备',
};

type ExportPhase = 'idle' | 'running' | 'done' | 'limited' | 'error' | 'step-up';

interface ExportOutcome {
  filename: string;
  rows: number | null;
  truncated: boolean | null;
  size: number;
  /** 客户端完成下载的时间；服务端 generatedAt 不用于伪装导出时间。 */
  exportedAt: string;
}

/** 本地无 step-up 时用的可恢复错误形状：与 403 一致，交给现有重验模态。 */
const STEP_UP_REQUIRED_ERROR = {
  status: 403,
  message: 'ADMIN_STEP_UP_REQUIRED',
  response: { data: { code: 'ADMIN_STEP_UP_REQUIRED' } },
};

function formatExportedAt(iso: string, timeZone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function filterSummary(query: AnalyticsQueryState): string {
  const parts = ANALYTICS_FILTER_NAMES
    .filter((name) => typeof query.filters[name] === 'string' && query.filters[name] !== '')
    .map((name) => `${FILTER_LABELS[name]}：${query.filters[name]}`);
  return parts.length > 0 ? parts.join('；') : '无';
}

function isLimitedRange(range: string): boolean {
  return range === '1y' || range === 'all';
}

export interface ExportPanelProps {
  query: AnalyticsQueryState;
  /** 当前窗口来自总览 coverage；没有加载完成前不伪造窗口日期。 */
  coverage?: AnalyticsCoverage | null;
  disabled?: boolean;
}

export default function ExportPanel({ query, coverage = null, disabled = false }: ExportPanelProps) {
  const uid = useId();
  const headingId = `${uid}-heading`;
  const helpId = `${uid}-help`;

  const [phase, setPhase] = useState<ExportPhase>('idle');
  const [outcome, setOutcome] = useState<ExportOutcome | null>(null);
  const [error, setError] = useState<AnalyticsError | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);

  const dimension = query.dimension ?? DEFAULT_ADMIN_DIMENSION;
  const dimensionLabel = DIMENSION_LABELS[dimension] ?? dimension;
  const limitedRange = isLimitedRange(query.range);
  const timeZone = coverage?.timezone || 'Asia/Shanghai';

  const windowLabel = coverage?.windowStartDay && coverage?.metricEndDay
    ? `${coverage.windowStartDay} 至 ${coverage.metricEndDay}`
    : `${rangeLabel(query.range)}（窗口以服务端返回为准）`;

  const filters = useMemo(() => filterSummary(query), [query]);
  /**
   * 查询签名只包含导出真正使用的字段：range / filters / dimension。
   * compare 只影响总览环比，导出不发送 compare，因此不触发无意义的清理。
   */
  const querySignature = useMemo(
    () => `${query.range}|${JSON.stringify(query.filters)}|${query.dimension ?? ''}`,
    [query.range, query.filters, query.dimension],
  );

  // 查询变化 = 用户已经换了一个导出目标：中止进行中的请求，清空上一份结果。
  // 这保证旧窗口的 Blob 不会在新筛选下继续下载或继续展示。
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
    setPhase('idle');
    setOutcome(null);
    setError(null);
  }, [querySignature]);

  // 组件卸载（含权限被收回导致的不渲染）时中止进行中的请求。
  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
  }, []);

  const runExport = useCallback(async () => {
    if (runningRef.current) return;

    // 前置门：没有有效 step-up 会话就不发请求。403 是唯一可恢复的形态，
    // 因此这里复用同一事件总线打开内联重验，而不是让用户看到 401/网络错误。
    if (!readAdminStepUp()) {
      setPhase('step-up');
      setOutcome(null);
      setError(null);
      notifyStepUpExpired(STEP_UP_REQUIRED_ERROR);
      return;
    }

    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    runningRef.current = true;

    // 显式 compare:false：导出只要当前窗口；不把 overview 的环比状态带进请求。
    const request = {
      range: query.range,
      filters: { ...query.filters },
      dimension,
      compare: false,
    };

    setPhase('running');
    setOutcome(null);
    setError(null);

    try {
      const result = await analyticsService.exportCsv(request, { signal: controller.signal });
      if (controller.signal.aborted || abortRef.current !== controller) return;

      setOutcome({ ...result, exportedAt: new Date().toISOString() });
      // 1y / all 的对象维度在服务端是 POLICY_LIMITED：0 行或拿不到行数时
      // 都不能把空文件当成成功导出（跨源读不到 X-Exported-Rows 的情况）。
      if (limitedRange && (result.rows === 0 || result.rows === null)) setPhase('limited');
      else setPhase('done');
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      if (notifyStepUpExpired(err)) {
        // 凭证已被服务端判定失效：清掉本地副本，避免下一次点击继续发送死凭证。
        clearAdminStepUp();
        setPhase('step-up');
        setOutcome(null);
        setError(null);
        return;
      }
      setPhase('error');
      setError(toAnalyticsRequestError(err));
    } finally {
      // 只释放「仍是当前请求」的锁：查询切换后用户可能已经发起了新导出，
      // 旧请求的 finally 不能把新请求的 running 标记清掉。
      if (abortRef.current === controller) {
        abortRef.current = null;
        runningRef.current = false;
      }
    }
  }, [dimension, limitedRange, query.filters, query.range]);

  const running = phase === 'running';
  const buttonLabel = running
    ? '正在导出…'
    : phase === 'step-up'
      ? '重新验证后重试导出'
      : phase === 'error'
        ? '重试导出'
        : phase === 'done' || phase === 'limited'
          ? '重新导出'
          : '导出当前筛选 CSV';

  const statusText = (() => {
    switch (phase) {
      case 'running':
        return '正在导出当前筛选的聚合 CSV…';
      case 'step-up':
        return '管理验证已过期或缺失，请先重新验证后再导出；当前查询与筛选已保留，不会自动重试。';
      case 'error':
        return `${analyticsErrorText(error)} 当前查询与筛选已保留，可手动重试。`;
      case 'limited': {
        const rowNote = outcome?.rows === null
          ? '行数不可验证（服务端未暴露响应头）'
          : `${outcome?.rows ?? 0} 行`;
        return `历史导出受限（POLICY_LIMITED）：${rangeLabel(query.range)} 只提供汇总与单维度排行，对象维度明细导出为 ${rowNote}；这不是成功导出，请缩小到近 7 / 30 / 90 天或增加筛选。`;
      }
      case 'done':
        if (outcome?.truncated === true) {
          return `已达到 ${formatNumber(MAX_EXPORT_ROWS)} 行上限，导出被截断；请缩小范围或增加筛选。`;
        }
        if (outcome?.rows === null) {
          return 'CSV 已生成；服务端未暴露行数响应头，无法确认行数。';
        }
        if (outcome?.rows === 0) {
          return 'CSV 已生成：当前条件下没有可导出的聚合行（0 行）。';
        }
        return `已导出 ${formatNumber(outcome?.rows)} 行聚合数据。`;
      default:
        return '尚未导出。导出只请求一次，不会自动重试。';
    }
  })();

  const rowsText = !outcome
    ? ''
    : outcome.rows === null
      ? '行数不可用（服务端未暴露响应头）'
      : `${formatNumber(outcome.rows)} 行`;

  const truncatedText = !outcome
    ? ''
    : outcome.truncated === true
      ? '已截断（达到服务端上限）'
      : outcome.truncated === false
        ? '未截断'
        : '截断状态不可用（服务端未暴露响应头）';

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={running}
      data-testid="export-panel"
      data-phase={phase}
      className={PANEL}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--sf-line)] px-3 py-2">
        <h3 id={headingId} className="text-[13px] font-semibold tracking-tight text-[var(--sf-ink)]">
          导出 CSV
        </h3>
        <span className="font-mono text-[10px] tracking-[0.14em] text-[var(--sf-ink-3)]">
          管理范围 · 有界聚合
        </span>
        <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
      </div>

      <div className="space-y-2 px-3 py-2.5">
        <dl className="m-0 grid gap-x-4 gap-y-1 text-[11px] leading-relaxed sm:grid-cols-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-1">
            <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">当前窗口</dt>
            <dd data-testid="export-window" className="m-0 min-w-0 truncate text-[var(--sf-ink-2)]">
              {windowLabel}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-1">
            <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">导出维度</dt>
            <dd data-testid="export-dimension" className="m-0 min-w-0 truncate text-[var(--sf-ink-2)]">
              {dimensionLabel}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-1 sm:col-span-2">
            <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">当前筛选</dt>
            <dd data-testid="export-filters" className="m-0 min-w-0 break-words text-[var(--sf-ink-2)]">
              {filters}
            </dd>
          </div>
          <div className="flex min-w-0 flex-wrap items-baseline gap-1 sm:col-span-2">
            <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">行数上限</dt>
            <dd data-testid="export-cap" className="m-0 min-w-0 text-[var(--sf-ink-2)]">
              预计最多 {formatNumber(MAX_EXPORT_ROWS)} 条聚合行（服务端有界；不是当前查询的总量）
            </dd>
          </div>
        </dl>

        {limitedRange ? (
          <p role="status" data-testid="export-range-warning" className={NOTE}>
            历史范围（1y / all）只提供汇总与单维度排行；对象维度明细导出在服务端是
            POLICY_LIMITED，可能为 0 行。需要对象明细请缩小到近 7 / 30 / 90 天。
          </p>
        ) : null}

        <p id={helpId} className="m-0 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">
          导出是独立查询：只含当前范围与筛选的聚合行，不复用本页排行 / 分页数据；不含 IP、访客标识、城市或原始访问记录。
          必须先通过管理员二次验证，失败或未验证时不会产生下载。
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="export-button"
            onClick={runExport}
            disabled={running || disabled}
            aria-busy={running}
            aria-describedby={helpId}
            className={BUTTON}
          >
            {buttonLabel}
          </button>
          <span className="text-[10px] leading-relaxed text-[var(--sf-ink-3)]">
            上限 {formatNumber(MAX_EXPORT_ROWS)} 行 · 需要 step-up 二次验证
          </span>
        </div>

        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="export-status"
          data-phase={phase}
          className={NOTE}
        >
          {statusText}
        </p>

        {outcome ? (
          <dl
            data-testid="export-result"
            className="m-0 grid gap-x-4 gap-y-1 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-[11px] leading-relaxed sm:grid-cols-2"
          >
            <div className="flex min-w-0 flex-wrap items-baseline gap-1 sm:col-span-2">
              <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">文件名</dt>
              <dd data-testid="export-filename" className="m-0 min-w-0 break-all font-mono text-[10px] text-[var(--sf-ink-2)]">
                {outcome.filename}
              </dd>
            </div>
            <div className="flex min-w-0 flex-wrap items-baseline gap-1">
              <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">导出时间</dt>
              <dd data-testid="export-generated-at" className="m-0 min-w-0 text-[var(--sf-ink-2)]">
                <time dateTime={outcome.exportedAt} className="font-mono tabular-nums">
                  {formatExportedAt(outcome.exportedAt, timeZone)}
                </time>
              </dd>
            </div>
            <div className="flex min-w-0 flex-wrap items-baseline gap-1">
              <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">行数</dt>
              <dd data-testid="export-rows" className="m-0 min-w-0 font-mono tabular-nums text-[var(--sf-ink-2)]">
                {rowsText}
              </dd>
            </div>
            <div className="flex min-w-0 flex-wrap items-baseline gap-1 sm:col-span-2">
              <dt className="font-mono text-[10px] tracking-[0.12em] text-[var(--sf-ink-3)]">截断</dt>
              <dd data-testid="export-truncated" className="m-0 min-w-0 text-[var(--sf-ink-2)]">
                {truncatedText}
              </dd>
            </div>
          </dl>
        ) : null}
      </div>
    </section>
  );
}
