import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

import useBreakpoint from '../../../hooks/useBreakpoint';
import { rangeLabel } from '../../../lib/analytics/format';
import {
  ANALYTICS_FILTER_NAMES,
  ANALYTICS_RANGES,
  DEFAULT_ANALYTICS_COMPARE,
  DEFAULT_ANALYTICS_LIMIT,
  DEFAULT_ANALYTICS_PAGE,
  DEFAULT_ANALYTICS_RANGE,
  PUBLIC_OVERVIEW_FILTERS,
  isCountryRegionConsistent,
  normalizeAnalyticsFilterValue,
  type AnalyticsFilterName,
  type AnalyticsFilters,
  type AnalyticsOverview,
  type AnalyticsQueryState,
  type AnalyticsRange,
  type AnalyticsScope,
} from '../../../lib/analytics/types';

/**
 * 后台分析工作台筛选器（计划 Task 9 / 设计 §3.2、§4.3、§8）。
 *
 * 职责边界：
 * - **只产出完整查询**：每次应用都发出一个完整的 `AnalyticsQueryState`
 *   （range / filters / compare / page / limit），由调用方通过 `useAnalytics`
 *   的 setter 写回地址栏。组件内部没有「独立于 URL 的筛选状态」，
 *   因此刷新、前进、后退、复制链接都以地址栏为准。
 * - **失败关闭**：`sanitizeAnalyticsQueryState` 与后端契约逐条镜像
 *   （值规范化、postId/path 互斥、country/region 自洽、公开范围没有管理筛选、
 *   非法 range / 非布尔 compare 回落到安全缺省），绝不发一个必然 400 的请求。
 * - **选项不新增接口**：只来自当前 overview 的 Top N（文章 / 来源 / 国家 / 设备）
 *   加上链接里已经选中的值；路径与地区没有 Top N 数据，改用受校验的文本输入，
 *   选项绝不会凭空生成。
 * - **桌面 inline、手机抽屉**：手机把组合筛选收进模态抽屉，草稿与已应用状态分离，
 *   「应用 / 取消」都不改错 state；抽屉有焦点陷阱、Esc 关闭与焦点归还。
 * - **角色门槛**：`scope === 'public'`（作者）时不渲染国家 / 地区 / 设备，
 *   也不把它们写回 URL——管理维度的数据永远到不了作者。
 */

export const ANALYTICS_CANONICAL_PATH = '/admin/insights';

export const FILTER_LABELS: Record<AnalyticsFilterName, string> = {
  postId: '文章',
  path: '页面路径',
  referrerOrigin: '来源',
  country: '国家/地区',
  region: '地区',
  device: '设备',
};

const DEVICE_LABELS: Record<string, string> = {
  desktop: '桌面',
  mobile: '手机',
  tablet: '平板',
  bot: '爬虫',
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const CONTROL =
  'min-h-9 w-full rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-2 py-1 font-mono text-[11px] text-[var(--sf-ink)] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';
const LABEL = 'mb-1 block font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--sf-ink-3)]';
const BUTTON =
  'min-h-9 rounded-[3px] border px-2.5 font-mono text-[11px] tracking-[0.04em] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';
const BUTTON_ON = `${BUTTON} border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)]`;
const BUTTON_OFF = `${BUTTON} border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)]`;
const BUTTON_QUIET = `${BUTTON} border-transparent text-[var(--sf-ink-3)] hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-transparent`;

export interface AnalyticsFilterOption {
  value: string;
  label: string;
}

export interface AnalyticsFilterOptions {
  posts: AnalyticsFilterOption[];
  referrers: AnalyticsFilterOption[];
  countries: AnalyticsFilterOption[];
  devices: AnalyticsFilterOption[];
}

/** 选项数据来源：overview 的 Top N 切片（作者拿到的 topDevices 是 null）。 */
export interface InsightsFilterSource {
  topPosts?: AnalyticsOverview['topPosts'] | null;
  topReferrers?: AnalyticsOverview['topReferrers'] | null;
  countries?: AnalyticsOverview['countries'] | null;
  topDevices?: AnalyticsOverview['topDevices'] | null;
}

export interface AnalyticsFiltersProps {
  query: AnalyticsQueryState;
  options: AnalyticsFilterOptions;
  /** `admin` = 管理员（含交叉筛选）；`public` = 作者的总览权限。 */
  scope: AnalyticsScope;
  /** 应用完整、已净化的查询；调用方负责写 URL。 */
  onApply: (next: AnalyticsQueryState) => void;
  /** 清除全部筛选（保留时间范围与环比）。 */
  onReset: () => void;
  /** 请求进行中：控件仍可操作，仅标记 busy。 */
  busy?: boolean;
}

/**
 * 旧入口 → canonical 工作台地址。
 *
 * `/admin/stats` 只保留重定向：query 原样带走（range / 筛选 / compare 都不丢），
 * hash 不带过去（新页面没有旧锚点），没有 query 时不制造空问号。
 */
export function canonicalInsightsUrl(search: string): string {
  const raw = typeof search === 'string' ? search : '';
  const hashIndex = raw.indexOf('#');
  const withoutHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  if (!withoutHash) return ANALYTICS_CANONICAL_PATH;
  const query = withoutHash.startsWith('?') ? withoutHash.slice(1) : withoutHash;
  return query ? `${ANALYTICS_CANONICAL_PATH}?${query}` : ANALYTICS_CANONICAL_PATH;
}

function isPublicFilter(name: AnalyticsFilterName): boolean {
  return (PUBLIC_OVERVIEW_FILTERS as readonly string[]).includes(name);
}

/**
 * 把任意「看起来像查询」的对象收口成可发请求的状态。
 *
 * 与 `parseAnalyticsUrl` / 服务端白名单逐条对齐，但这里服务的是**用户刚做出的选择**：
 * 非法值直接丢弃而不是回落到上一次值，维度在 postId/path 之间跟随，
 * 公开范围永远拿不到 country / region / device。
 */
export function sanitizeAnalyticsQueryState(
  next: AnalyticsQueryState,
  scope: AnalyticsScope,
): AnalyticsQueryState {
  const source = next?.filters ?? {};
  const filters: AnalyticsFilters = {};
  for (const name of ANALYTICS_FILTER_NAMES) {
    if (scope === 'public' && !isPublicFilter(name)) continue;
    const raw = source[name];
    if (typeof raw !== 'string') continue;
    const normalized = normalizeAnalyticsFilterValue(name, raw);
    if (normalized !== null) filters[name] = normalized;
  }

  // 对象分区互斥：保留 postId（文章是更具体的对象），丢弃 page 路径。
  if (filters.postId !== undefined) delete filters.path;
  // region 的汇总键以 `country|` 开头：不自洽的一对交给服务端必然 400。
  if (
    filters.country !== undefined
    && filters.region !== undefined
    && !isCountryRegionConsistent(filters)
  ) {
    delete filters.region;
  }

  const range: AnalyticsRange = (ANALYTICS_RANGES as readonly string[]).includes(next?.range)
    ? next.range
    : DEFAULT_ANALYTICS_RANGE;
  const compare = typeof next?.compare === 'boolean' ? next.compare : DEFAULT_ANALYTICS_COMPARE;

  let dimension = scope === 'admin' ? next?.dimension : undefined;
  // 维度必须与保留下来的对象筛选一致，否则服务端 400 DIMENSION_FILTER_CONFLICT。
  if (dimension !== undefined && filters.postId !== undefined && dimension === 'path') {
    dimension = 'post';
  } else if (dimension !== undefined && filters.path !== undefined && dimension === 'post') {
    dimension = 'path';
  }

  const page = Number.isInteger(next?.page) && (next.page as number) >= 1
    ? (next.page as number)
    : DEFAULT_ANALYTICS_PAGE;
  const limit = Number.isInteger(next?.limit) && (next.limit as number) >= 1
    ? (next.limit as number)
    : DEFAULT_ANALYTICS_LIMIT;

  return { range, filters, compare, dimension, page, limit };
}

/** 选项 = 当前 overview Top N；不请求额外 options 接口。 */
export function buildInsightsFilterOptions(
  overview: InsightsFilterSource | null,
): AnalyticsFilterOptions {
  const posts = (overview?.topPosts ?? []).map((post) => ({
    value: post.key,
    label: post.title || post.slug || post.key,
  }));
  const referrers = (overview?.topReferrers ?? []).map((referrer) => ({
    value: referrer.key,
    label: referrer.key,
  }));
  const countries = (overview?.countries ?? []).map((country) => ({
    value: country.key,
    label: country.key,
  }));
  // topDevices === null 表示「无权限」（作者），不是「没有设备数据」：
  // 两者都产出空选项，但调用方只在管理 scope 渲染设备控件。
  const devices = (overview?.topDevices ?? []).map((device) => ({
    value: device.key,
    label: DEVICE_LABELS[device.key] ?? device.key,
  }));
  return { posts, referrers, countries, devices };
}

function withFilterValue(
  state: AnalyticsQueryState,
  name: AnalyticsFilterName,
  value: string | null,
): AnalyticsQueryState {
  const filters: AnalyticsFilters = { ...state.filters };
  const trimmed = value === null ? '' : String(value).trim();
  if (!trimmed) {
    delete filters[name];
  } else {
    filters[name] = trimmed;
    // 互斥分区：设置一侧时清掉另一侧（与 hook 的 setFilter 同一条规则）。
    if (name === 'postId') delete filters.path;
    if (name === 'path') delete filters.postId;
  }
  return { ...state, filters };
}

function filterValueLabel(
  name: AnalyticsFilterName,
  value: string,
  options: AnalyticsFilterOptions,
): string {
  if (name === 'postId') {
    return options.posts.find((option) => option.value === value)?.label ?? value;
  }
  if (name === 'device') return DEVICE_LABELS[value] ?? value;
  return value;
}

function activeFilterNames(filters: AnalyticsFilters): AnalyticsFilterName[] {
  return ANALYTICS_FILTER_NAMES.filter((name) => {
    const value = filters[name];
    return typeof value === 'string' && value.length > 0;
  });
}

interface SelectFieldProps {
  id: string;
  label: string;
  value: string | undefined;
  options: AnalyticsFilterOption[];
  placeholder?: string;
  onChange: (value: string | null) => void;
}

function SelectField({ id, label, value, options, placeholder = '全部', onChange }: SelectFieldProps) {
  const current = value ?? '';
  // 链接里已选中的值即使不在 Top N 里也必须出现在选项里，否则控件会显示空值。
  const items = current !== '' && !options.some((option) => option.value === current)
    ? [...options, { value: current, label: current }]
    : options;
  return (
    <div className="min-w-0">
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <select
        id={id}
        value={current}
        onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        className={CONTROL}
      >
        <option value="">{placeholder}</option>
        {items.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

interface TextFieldProps {
  id: string;
  name: AnalyticsFilterName;
  label: string;
  hint: string;
  placeholder?: string;
  value: string | undefined;
  onChange: (value: string | null) => void;
}

/**
 * 路径 / 地区没有 Top N 选项，用受校验的文本输入：
 * 回车应用，非法值只提示、不写进查询（不静默改成别的值）。
 */
function TextField({ id, name, label, hint, placeholder, value, onChange }: TextFieldProps) {
  const [text, setText] = useState(value ?? '');
  const [error, setError] = useState('');

  useEffect(() => {
    setText(value ?? '');
    setError('');
  }, [value]);

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      setError('');
      onChange(null);
      return;
    }
    if (normalizeAnalyticsFilterValue(name, trimmed) === null) {
      setError(`${label}无效，未应用`);
      return;
    }
    setError('');
    onChange(trimmed);
  };

  const hintId = `${id}-hint`;
  return (
    <div className="min-w-0">
      <label htmlFor={id} className={LABEL}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={text}
        placeholder={placeholder}
        aria-describedby={hintId}
        aria-invalid={error ? true : undefined}
        onChange={(event) => {
          setText(event.target.value);
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        }}
        className={CONTROL}
      />
      <p
        id={hintId}
        className={`mt-1 text-[10px] leading-snug ${error ? 'text-[var(--sf-ink)]' : 'text-[var(--sf-ink-3)]'}`}
      >
        {error || hint}
      </p>
    </div>
  );
}

interface FilterFieldsProps {
  state: AnalyticsQueryState;
  scope: AnalyticsScope;
  options: AnalyticsFilterOptions;
  idPrefix: string;
  onChange: (next: AnalyticsQueryState) => void;
}

function FilterFields({ state, scope, options, idPrefix, onChange }: FilterFieldsProps) {
  const crossFilter = scope === 'admin';
  const id = (suffix: string) => `${idPrefix}-filter-${suffix}`;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <span className={`${LABEL} block`}>时间范围</span>
          <div role="group" aria-label="时间范围" className="flex flex-wrap gap-1.5">
            {ANALYTICS_RANGES.map((range) => {
              const active = state.range === range;
              return (
                <button
                  key={range}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ ...state, range })}
                  className={active ? BUTTON_ON : BUTTON_OFF}
                >
                  {rangeLabel(range)}
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">
            周期对比
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={state.compare}
            onClick={() => onChange({ ...state, compare: !state.compare })}
            className={state.compare ? BUTTON_ON : BUTTON_OFF}
          >
            环比上一周期{state.compare ? '：开' : '：关'}
          </button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <SelectField
          id={id('postId')}
          label={FILTER_LABELS.postId}
          value={state.filters.postId}
          options={options.posts}
          onChange={(value) => onChange(withFilterValue(state, 'postId', value))}
        />
        <TextField
          id={id('path')}
          name="path"
          label={FILTER_LABELS.path}
          hint="站内路径（/ 开头），回车应用"
          placeholder="/about"
          value={state.filters.path}
          onChange={(value) => onChange(withFilterValue(state, 'path', value))}
        />
        <SelectField
          id={id('referrerOrigin')}
          label={FILTER_LABELS.referrerOrigin}
          value={state.filters.referrerOrigin}
          options={options.referrers}
          onChange={(value) => onChange(withFilterValue(state, 'referrerOrigin', value))}
        />
        {crossFilter ? (
          <>
            <SelectField
              id={id('country')}
              label={FILTER_LABELS.country}
              value={state.filters.country}
              options={options.countries}
              onChange={(value) => onChange(withFilterValue(state, 'country', value))}
            />
            <TextField
              id={id('region')}
              name="region"
              label={FILTER_LABELS.region}
              hint="汇总键 country|region，回车应用"
              placeholder="CN|beijing"
              value={state.filters.region}
              onChange={(value) => onChange(withFilterValue(state, 'region', value))}
            />
            <SelectField
              id={id('device')}
              label={FILTER_LABELS.device}
              value={state.filters.device}
              options={options.devices}
              onChange={(value) => onChange(withFilterValue(state, 'device', value))}
            />
          </>
        ) : null}
      </div>

      {crossFilter ? (
        <p className="m-0 text-[10px] leading-relaxed text-[var(--sf-ink-3)]">
          国家 / 地区 / 设备是下钻（step-up）交叉筛选：总览数字不受它们影响，
          明细表在 Task 10 接入；服务端对非管理员一律拒绝。
        </p>
      ) : null}
    </div>
  );
}

interface ActiveFiltersProps {
  filters: AnalyticsFilters;
  options: AnalyticsFilterOptions;
  busy?: boolean;
  onRemove: (name: AnalyticsFilterName) => void;
}

function ActiveFilters({ filters, options, busy = false, onRemove }: ActiveFiltersProps) {
  const names = activeFilterNames(filters);
  if (names.length === 0) return null;
  return (
    <div
      data-testid="active-filters"
      aria-label="已选筛选"
      aria-busy={busy}
      className="flex min-w-0 flex-wrap items-center gap-1.5"
    >
      <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">
        已选
      </span>
      {names.map((name) => (
        <span
          key={name}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-2 py-1 font-mono text-[10px] text-[var(--sf-ink-2)]"
        >
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">
            {FILTER_LABELS[name]}：{filterValueLabel(name, filters[name] as string, options)}
          </span>
          <button
            type="button"
            aria-label={`移除筛选：${FILTER_LABELS[name]}`}
            onClick={() => onRemove(name)}
            className="shrink-0 rounded-[2px] px-1 text-[var(--sf-ink-3)] transition-colors hover:text-[var(--sf-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
          >
            <span aria-hidden="true">×</span>
          </button>
        </span>
      ))}
    </div>
  );
}

export default function AnalyticsFilters({
  query,
  options,
  scope,
  onApply,
  onReset,
  busy = false,
}: AnalyticsFiltersProps) {
  const { isMobile } = useBreakpoint();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState<AnalyticsQueryState>(query);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerId = useId();
  const drawerTitleId = `${drawerId}-title`;

  const activeCount = activeFilterNames(query.filters).length;

  // 打开抽屉时从「当前已应用查询」重新起稿：上一次取消的草稿绝不残留。
  useEffect(() => {
    if (drawerOpen) setDraft(query);
  }, [drawerOpen, query]);

  // 打开：锁滚动 + 焦点进入抽屉；关闭：恢复滚动并把焦点归还筛选入口。
  useEffect(() => {
    if (!drawerOpen) return;
    const panel = drawerRef.current;
    // 关闭时把焦点还给「筛选」入口；这里先取住元素，避免 cleanup 时 ref 已指向新节点。
    const trigger = triggerRef.current;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => {
      const first = panel?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first ?? panel)?.focus({ preventScroll: true });
    }, 0);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = originalOverflow;
      trigger?.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  const apply = useCallback(
    (next: AnalyticsQueryState) => {
      onApply(sanitizeAnalyticsQueryState(next, scope));
    },
    [onApply, scope],
  );

  // 请求进行中仍允许改筛选：hook 会取消/丢弃过期响应，地址栏始终是唯一事实来源。
  const commit = apply;

  const handleDrawerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setDrawerOpen(false);
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = drawerRef.current;
    if (!panel) return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const removeFilter = (name: AnalyticsFilterName) => {
    commit(withFilterValue(query, name, null));
  };

  return (
    <section
      aria-label="分析筛选"
      data-testid="analytics-filters"
      aria-busy={busy}
      className="min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3"
    >
      {isMobile ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            ref={triggerRef}
            type="button"
            data-testid="filters-trigger"
            onClick={() => setDrawerOpen(true)}
            aria-expanded={drawerOpen}
            aria-controls={drawerOpen ? drawerId : undefined}
            className={BUTTON_OFF}
          >
            筛选{activeCount > 0 ? `（${activeCount}）` : ''}
          </button>
          <ActiveFilters filters={query.filters} options={options} busy={busy} onRemove={removeFilter} />
          <button
            type="button"
            onClick={onReset}
            disabled={activeCount === 0}
            className={BUTTON_QUIET}
          >
            清除全部筛选
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <div data-testid="filters-inline">
            <FilterFields
              state={query}
              scope={scope}
              options={options}
              idPrefix="inline"
              onChange={commit}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ActiveFilters filters={query.filters} options={options} busy={busy} onRemove={removeFilter} />
            <button
              type="button"
              onClick={onReset}
              disabled={activeCount === 0}
              className={BUTTON_QUIET}
            >
              清除全部筛选
            </button>
          </div>
        </div>
      )}

      {isMobile && drawerOpen ? (
        <div className="fixed inset-0 z-50 flex">
          <div
            className="absolute inset-0 bg-black/45"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <div
            ref={drawerRef}
            id={drawerId}
            data-testid="filters-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby={drawerTitleId}
            tabIndex={-1}
            onKeyDown={handleDrawerKeyDown}
            className="relative ml-auto flex h-[100dvh] w-[min(26rem,92dvw)] flex-col overflow-y-auto border-l border-[var(--sf-line)] bg-[var(--sf-surface)] p-4 outline-none"
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 id={drawerTitleId} className="m-0 text-sm font-semibold tracking-tight text-[var(--sf-ink)]">
                筛选条件
              </h2>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="关闭筛选"
                className={BUTTON_QUIET}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>

            <FilterFields
              state={draft}
              scope={scope}
              options={options}
              idPrefix="drawer"
              onChange={(next) => setDraft(sanitizeAnalyticsQueryState(next, scope))}
            />

            <div className="mt-4 flex items-center justify-end gap-2 border-t border-[var(--sf-line)] pt-3">
              <button type="button" onClick={() => setDrawerOpen(false)} className={BUTTON_OFF}>
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  apply(draft);
                  setDrawerOpen(false);
                }}
                className={BUTTON_ON}
              >
                应用
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
