import React, { useCallback, useId, useMemo, useRef, useState } from 'react';

import {
  UNKNOWN_VALUE,
  analyticsErrorText,
  detailText,
  formatNumber,
} from '../../../lib/analytics/format';
import type {
  AnalyticsDimension,
  AnalyticsDrilldownItem,
  AnalyticsError,
  AnalyticsPagination,
  AnalyticsSectionStatus,
} from '../../../lib/analytics/types';

/**
 * 维度浏览器（计划 Task 10 / 设计 §3.2、§3.3、§4.3）。
 *
 * 职责：
 * - **四个维度入口**：文章 / 来源 / 国家地区 / 设备共用同一套 tablist，
 *   切换只回调 `onDimension`，组件自己绝不发请求、绝不拼合不同窗口的数据；
 * - **显式激活**：`active === false` 时只渲染入口与说明，不渲染聚合明细，
 *   保证工作台首屏不会因为「默认维度」自动请求 step-up 接口；
 * - **稳定排序**：排序只在当前页内生效（服务端按浏览量降序 + 稳定 value_key
 *   返回跨页顺序），等值行按 key 升序保持稳定，不因重排抖动；表头是真正的
 *   button 并带 `aria-sort`；
 * - **有界分页**：页码只来自服务端 `pagination`，上一页/下一页在边界禁用，
 *   越界不回调 `onPage`；
 * - **诚实文案**：`POLICY_LIMITED` / `CROSS_FILTER_REQUIRES_RAW` 是能力说明，
 *   不是失败，因此不给错误态、也不给「重试」按钮；只有真实失败才显示可重试错误；
 * - **不泄漏标题**：文章 `unavailable` 桶固定显示「已下架文章」，即使 DTO 里带了
 *   标题也不显示，更不生成任何链接；
 * - **移动端**：表格放在可聚焦（`tabIndex=0`）的横向滚动容器里，列不会被压扁。
 */

export const EXPLORER_DIMENSIONS = ['post', 'referrer', 'country', 'device'] as const;
export type ExplorerDimension = (typeof EXPLORER_DIMENSIONS)[number];

export const DIMENSION_LABELS: Record<string, string> = {
  post: '文章',
  path: '页面',
  referrer: '来源',
  country: '国家/地区',
  region: '地区',
  device: '设备',
};

export const DEVICE_LABELS: Record<string, string> = {
  desktop: '桌面',
  mobile: '手机',
  tablet: '平板',
  bot: '爬虫',
};

/** 文章维度里「已下架 / 已删除」的稳定桶：不公开标题。 */
export const UNAVAILABLE_BUCKET = 'unavailable';
export const UNAVAILABLE_LABEL = '已下架文章';

export type DimensionSortKey = 'views' | 'visitorDays';
export type SortDirection = 'asc' | 'desc';

export interface DimensionSortState {
  key: DimensionSortKey;
  direction: SortDirection;
}

const DEFAULT_SORT: DimensionSortState = { key: 'views', direction: 'desc' };

export interface DimensionExplorerProps {
  dimension: AnalyticsDimension;
  items: AnalyticsDrilldownItem[];
  pagination?: AnalyticsPagination | null;
  /** 下钻是否已显式激活；false 时不渲染明细，也不请求任何数据。 */
  active?: boolean;
  status?: AnalyticsSectionStatus;
  error?: AnalyticsError | null;
  /** `coverage.detail`：能力代码明确区分「能力边界」与「服务失败」。 */
  detail?: string | null;
  selectedKey?: string | null;
  /** 受控排序（可选）；不传时组件自己维护页内排序。 */
  sort?: DimensionSortState;
  onSelect: (key: string) => void;
  onPage: (page: number) => void;
  onSort?: (sort: DimensionSortState) => void;
  onDimension?: (dimension: AnalyticsDimension) => void;
  onActivate?: () => void;
  onRetry?: () => void;
}

const PANEL = 'min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const BUTTON =
  'min-h-9 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';
const NOTE =
  'm-0 rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2 text-caption leading-relaxed text-[var(--sf-ink-2)]';

function isCapability(detail: string | null | undefined): boolean {
  return detail === 'POLICY_LIMITED' || detail === 'CROSS_FILTER_REQUIRES_RAW';
}

/** 展示标签：文章 unavailable 桶永远不显示 DTO 标题；设备用可读名称。 */
export function dimensionItemLabel(
  dimension: AnalyticsDimension,
  item: Pick<AnalyticsDrilldownItem, 'key' | 'label'>,
): string {
  if (dimension === 'post' && item.key === UNAVAILABLE_BUCKET) return UNAVAILABLE_LABEL;
  if (dimension === 'device') return DEVICE_LABELS[item.key] ?? (item.label || item.key);
  return item.label || item.key || UNKNOWN_VALUE;
}

/**
 * 页内稳定排序：等值行按 key 升序作为次级键，与服务端 `views DESC, key ASC`
 * 的口径一致；跨页顺序仍然完全由服务端决定（这里只排当前页）。
 */
export function sortDimensionItems(
  items: readonly AnalyticsDrilldownItem[],
  sort: DimensionSortState,
): AnalyticsDrilldownItem[] {
  const factor = sort.direction === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    const left = typeof a[sort.key] === 'number' ? a[sort.key] : 0;
    const right = typeof b[sort.key] === 'number' ? b[sort.key] : 0;
    if (left !== right) return (left - right) * factor;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

export default function DimensionExplorer({
  dimension,
  items,
  pagination = null,
  active = true,
  status = 'ready',
  error = null,
  detail = null,
  selectedKey = null,
  sort,
  onSelect,
  onPage,
  onSort,
  onDimension,
  onActivate,
  onRetry,
}: DimensionExplorerProps) {
  const uid = useId();
  const headingId = `${uid}-heading`;
  const tableRegionId = `${uid}-table`;
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [innerSort, setInnerSort] = useState<DimensionSortState>(DEFAULT_SORT);
  const effectiveSort = sort ?? innerSort;

  /**
   * 可切换维度 = 四个主入口 + 当前维度。
   *
   * `path` / `region` 不在四个主入口里：如果当前维度是它们而 tablist 只渲染
   * 四个固定 tab，就会没有任何 `aria-selected`、漫游 `tabIndex` 全为 -1，
   * 键盘和读屏都没有焦点落点。把当前维度补进 tablist 保证「当前维度」始终
   * 可聚焦，同时保持四个主入口不变。
   */
  const tabs = useMemo<readonly string[]>(() => {
    const list: string[] = [...EXPLORER_DIMENSIONS];
    if (!list.includes(dimension)) list.push(dimension);
    return list;
  }, [dimension]);
  const selectedTabId = `${uid}-tab-${dimension}`;
  const panelId = `${uid}-panel`;

  const changeSort = useCallback(
    (key: DimensionSortKey) => {
      const next: DimensionSortState = effectiveSort.key === key
        ? { key, direction: effectiveSort.direction === 'desc' ? 'asc' : 'desc' }
        : { key, direction: 'desc' };
      setInnerSort(next);
      onSort?.(next);
    },
    [effectiveSort, onSort],
  );

  const rows = useMemo(() => sortDimensionItems(items, effectiveSort), [items, effectiveSort]);

  const totalPages = pagination && Number.isFinite(pagination.totalPages) ? pagination.totalPages : 0;
  const page = pagination && Number.isFinite(pagination.page) && pagination.page >= 1 ? pagination.page : 1;
  const total = pagination && Number.isFinite(pagination.total) ? pagination.total : 0;
  const busy = status === 'loading';
  const prevDisabled = busy || page <= 1;
  const nextDisabled = busy || totalPages === 0 || page >= totalPages;

  const goToPage = useCallback(
    (target: number) => {
      if (busy) return;
      if (!Number.isInteger(target) || target < 1) return;
      if (totalPages === 0 || target > totalPages || target === page) return;
      onPage(target);
    },
    [busy, onPage, page, totalPages],
  );

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: string) => {
    const order = tabs;
    const index = order.indexOf(current);
    if (index === -1) return;
    let nextIndex: number;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % order.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + order.length) % order.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = order.length - 1;
    else return;
    event.preventDefault();
    const nextDimension = order[nextIndex]!;
    tabRefs.current[nextDimension]?.focus();
    onDimension?.(nextDimension as AnalyticsDimension);
  };

  const capability = isCapability(detail) ? detailText(detail) : '';
  const showTable = active && rows.length > 0 && !capability;
  // 分页独立于表格：页内 rows 为空（例如筛选后该页没有数据）时仍然要能
  // 回到第 1 页，不能把唯一的分页控件一起藏掉。
  const showPagination = active && !capability && pagination !== null && totalPages > 0;
  const sortableHeader = (key: DimensionSortKey, label: string) => {
    const isActive = effectiveSort.key === key;
    const ariaSort = isActive ? (effectiveSort.direction === 'desc' ? 'descending' : 'ascending') : 'none';
    return (
      <th
        scope="col"
        aria-sort={ariaSort}
        className="whitespace-nowrap px-3 py-2 text-right font-medium"
      >
        <button
          type="button"
          onClick={() => changeSort(key)}
          className="inline-flex items-center gap-1 rounded-[2px] border-0 bg-transparent p-0 font-mono text-caption tracking-[0.1em] text-[var(--sf-ink-3)] transition-colors hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
        >
          {label}
          <span aria-hidden="true" className="text-caption">
            {isActive ? (effectiveSort.direction === 'desc' ? '▼' : '▲') : '↕'}
          </span>
        </button>
      </th>
    );
  };

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={busy}
      data-testid="dimension-explorer"
      data-active={active ? 'true' : 'false'}
      className={PANEL}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--sf-line)] px-3 py-2">
        <h3 id={headingId} className="text-label font-semibold tracking-tight text-[var(--sf-ink)]">
          维度分析
        </h3>
        <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
        <span className="font-mono text-caption tracking-[0.12em] text-[var(--sf-ink-3)]">
          {active ? `当前维度：${DIMENSION_LABELS[dimension] ?? dimension}` : '尚未进入'}
        </span>
      </div>

      <div
        role="tablist"
        aria-label="维度切换"
        data-testid="dimension-tabs"
        className="flex flex-wrap items-center gap-1 border-b border-[var(--sf-line-soft)] px-3 py-2"
      >
        {tabs.map((value) => {
          const selected = value === dimension;
          return (
            <button
              key={value}
              id={`${uid}-tab-${value}`}
              ref={(node) => {
                tabRefs.current[value] = node;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              // 所有 tab 都指向同一个 tabpanel；即使当前维度不是四个主入口之一，
              // 面板语义仍然完整（tab → tabpanel，tabpanel 反向标注 selected tab）。
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => onDimension?.(value as AnalyticsDimension)}
              onKeyDown={(event) => handleTabKeyDown(event, value)}
              className={`min-h-9 rounded-[2px] px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
                selected
                  ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
                  : 'text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]'
              }`}
            >
              {DIMENSION_LABELS[value] ?? value}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={selectedTabId}
        data-testid="dimension-panel"
        className="space-y-2 px-3 py-2.5"
      >
        {!active ? (
          <div className="flex flex-wrap items-center gap-2">
            <p data-testid="dimension-idle" className={NOTE}>
              维度分析尚未开始。总览只请求聚合总览；进入某个维度后才会向服务端请求下钻聚合
              （需要管理员二次验证）。
            </p>
            {onActivate ? (
              <button type="button" onClick={onActivate} data-testid="dimension-activate" className={BUTTON}>
                进入分析
              </button>
            ) : null}
          </div>
        ) : null}

        {/*
          错误优先于「上一次成功结果」的能力说明：403 step-up 过期 / 网络失败时
          旧响应里的 `coverage.detail` 已经不能代表当前请求，绝不能用它把错误藏掉。
          两者同时存在时都渲染，但错误在前。
        */}
        {active && error ? (
          <div
            role="alert"
            data-testid="dimension-error"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 text-xs text-[var(--sf-ink-2)]"
          >
            <span>{analyticsErrorText(error)}</span>
            {onRetry ? (
              <button type="button" onClick={onRetry} className={BUTTON}>
                重试维度聚合
              </button>
            ) : null}
          </div>
        ) : null}

        {capability ? (
          <p role="status" data-testid="dimension-capability" className={NOTE}>
            {error ? `上一次成功结果的能力说明：${capability}` : `${capability}（这是能力边界，不是加载失败，不需要重试）`}
          </p>
        ) : null}

        {active && !capability && !error ? (
          <p data-testid="dimension-status" className="m-0 text-caption text-[var(--sf-ink-3)]">
            {busy
              ? '正在请求下钻聚合…'
              : status === 'idle'
                ? '尚未请求下钻'
                : rows.length === 0
                  ? page > 1
                    ? '当前筛选下这一页没有数据，可返回第 1 页'
                    : '当前筛选下暂无该维度数据'
                  : `已返回 ${formatNumber(total)} 条聚合`}
          </p>
        ) : null}

        {showTable ? (
          <>
            <div
              id={tableRegionId}
              role="region"
              aria-label={`${DIMENSION_LABELS[dimension] ?? dimension}维度聚合明细（可横向滚动）`}
              tabIndex={0}
              data-testid="dimension-table-scroll"
              className="max-h-80 overflow-x-auto overflow-y-auto rounded-[3px] border border-[var(--sf-line-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
            >
              <table
                data-testid="dimension-table"
                className="w-full min-w-[34rem] border-collapse text-left text-xs"
              >
                <caption className="sr-only">
                  {DIMENSION_LABELS[dimension] ?? dimension}维度聚合明细
                </caption>
                <thead>
                  <tr className="border-b border-[var(--sf-line)] text-caption uppercase tracking-[0.12em] text-[var(--sf-ink-3)]">
                    <th scope="col" className="px-3 py-2 font-medium">
                      对象
                    </th>
                    {sortableHeader('views', '浏览量')}
                    {sortableHeader('visitorDays', '访客·日')}
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      明细
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const label = dimensionItemLabel(dimension, row);
                    const selected = selectedKey !== null && selectedKey === row.key;
                    return (
                      <tr
                        key={row.key}
                        data-key={row.key}
                        data-selected={selected ? 'true' : 'false'}
                        className="border-b border-[var(--sf-line-soft)] last:border-b-0"
                      >
                        <th
                          scope="row"
                          className="max-w-[16rem] truncate px-3 py-1.5 font-normal text-[var(--sf-ink)]"
                        >
                          {label}
                        </th>
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink)]">
                          {formatNumber(row.views)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--sf-ink-2)]">
                          {formatNumber(row.visitorDays)}
                        </td>
                        <td className="px-3 py-1.5 text-right">
                          {dimension === 'post' && row.key === UNAVAILABLE_BUCKET ? (
                            // 已下架文章是一个合并桶，没有单一对象可下钻：
                            // 不给入口，也不提供标题，避免把桶当成某篇文章。
                            <span className="font-mono text-caption text-[var(--sf-ink-3)]">不可下钻</span>
                          ) : (
                            <button
                              type="button"
                              aria-pressed={selected}
                              aria-label={`查看 ${label} 明细`}
                              onClick={() => onSelect(row.key)}
                              className="rounded-[2px] border border-[var(--sf-line-control)] px-2 py-0.5 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
                            >
                              查看
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <p
              data-testid="dimension-sort-note"
              className="m-0 text-caption leading-relaxed text-[var(--sf-ink-3)]"
            >
              排序仅作用于当前页（本页 {formatNumber(rows.length)} 行，等值行按对象键升序保持稳定）；
              跨页顺序由服务端按浏览量降序、相同浏览量按对象键升序决定，不是全量重排。
            </p>
          </>
        ) : null}

        {showPagination ? (
          <div
            data-testid="dimension-pagination"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sf-line-soft)] pt-2 text-caption text-[var(--sf-ink-3)]"
          >
            <span className="font-mono tabular-nums">
              共 {formatNumber(total)} 条 · 第 {page} / {totalPages} 页 · 每页 {formatNumber(pagination?.limit)}
              条
            </span>
            <span className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => goToPage(page - 1)}
                disabled={prevDisabled}
                className={BUTTON}
              >
                上一页
              </button>
              <button
                type="button"
                onClick={() => goToPage(page + 1)}
                disabled={nextDisabled}
                className={BUTTON}
              >
                下一页
              </button>
            </span>
          </div>
        ) : null}
      </div>
    </section>
  );
}
