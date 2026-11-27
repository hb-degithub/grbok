/**
 * 分析看板数据层 hook（设计 §6.1 / §9.1）。
 *
 * 一个 hook 管三种「状态机」之外的横切关注点：
 * - URL 是唯一事实来源：只解析白名单参数（range / 筛选 / dimension / page / limit），
 *   非法值失败关闭并留下 `urlIssues`，绝不被静默当成合法请求；
 * - 公开范围不泄露管理筛选：country / region / device、dimension、page、limit
 *   既不进请求也不写回 URL；
 * - 切换筛选时中止或丢弃旧响应，旧响应永远不能覆盖新条件；
 * - overview 与 drilldown 是两套独立状态：一侧失败保留上一次成功数据，
 *   并各自有 retry，不强制整页刷新；
 * - 后退/前进（popstate）恢复 URL 状态，不产生重复历史条目。
 *
 * DTO 里的 null 原样保留（能力限制/不可用），由 format.ts 显示成「—」而不是 0。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { notifyStepUpExpired } from '../../lib/step-up-recovery';
import {
  ANALYTICS_DIMENSIONS,
  ANALYTICS_FILTER_NAMES,
  ANALYTICS_RANGES,
  DEFAULT_ADMIN_DIMENSION,
  DEFAULT_ANALYTICS_COMPARE,
  DEFAULT_ANALYTICS_LIMIT,
  DEFAULT_ANALYTICS_PAGE,
  DEFAULT_ANALYTICS_RANGE,
  MAX_ANALYTICS_LIMIT,
  MAX_ANALYTICS_PAGE,
  PUBLIC_OVERVIEW_FILTERS,
  isAnalyticsCancellation,
  isCountryRegionConsistent,
  normalizeAnalyticsFilterValue,
  type AnalyticsDimension,
  type AnalyticsDrilldown,
  type AnalyticsError,
  type AnalyticsFilterName,
  type AnalyticsFilters,
  type AnalyticsOverview,
  type AnalyticsQuery,
  type AnalyticsQueryState,
  type AnalyticsRange,
  type AnalyticsScope,
  type AnalyticsSectionStatus,
  type AnalyticsUrlIssue,
} from '../../lib/analytics/types';
import { analyticsService } from '../../lib/services/analyticsService';

export interface UseAnalyticsOptions {
  scope: AnalyticsScope;
}

export interface UseAnalyticsResult {
  scope: AnalyticsScope;
  query: AnalyticsQueryState;
  overview: AnalyticsOverview | null;
  drilldown: AnalyticsDrilldown | null;
  overviewStatus: AnalyticsSectionStatus;
  drilldownStatus: AnalyticsSectionStatus;
  overviewError: AnalyticsError | null;
  drilldownError: AnalyticsError | null;
  /** 便捷别名：总览状态（旧看板习惯）。 */
  loading: boolean;
  error: AnalyticsError | null;
  /** 被丢弃的 URL 参数（非法值 / 越权参数），供 UI 解释「链接里的条件没生效」。 */
  urlIssues: AnalyticsUrlIssue[];
  activeFilterCount: number;
  setRange: (range: AnalyticsRange) => void;
  setFilter: (name: AnalyticsFilterName, value: string | null) => void;
  clearFilters: () => void;
  setDimension: (dimension: AnalyticsDimension) => void;
  setPage: (page: number) => void;
  setLimit: (limit: number) => void;
  retryOverview: () => void;
  retryDrilldown: () => void;
  retry: () => void;
}

export interface ParsedAnalyticsUrl {
  query: AnalyticsQueryState;
  issues: AnalyticsUrlIssue[];
}

const RANGE_VALUES: readonly string[] = ANALYTICS_RANGES;
const DIMENSION_VALUES: readonly string[] = ANALYTICS_DIMENSIONS;
const PUBLIC_FILTER_VALUES: readonly string[] = PUBLIC_OVERVIEW_FILTERS;

const STATUS_CODES: Record<number, string> = {
  400: 'INVALID_FILTER',
  401: 'UNAUTHORIZED',
  403: 'ADMIN_STEP_UP_REQUIRED',
  404: 'QUERY_FAILED',
  429: 'RATE_LIMITED',
  500: 'QUERY_FAILED',
  503: 'META_UNAVAILABLE',
};

function currentSearch(): string {
  if (typeof window === 'undefined') return '';
  return window.location.search || '';
}

function isPublicOverviewFilter(name: string): boolean {
  return PUBLIC_FILTER_VALUES.includes(name);
}

function readPositiveInt(value: string): number | null {
  if (!/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * URL 里的单个筛选值：与 service 共用同一套后端镜像校验。
 * 非法值一律丢弃（调用方记录 issue），绝不把「看起来能发」的原始值交给请求。
 */
function normalizeUrlFilter(name: AnalyticsFilterName, value: string): string | null {
  return normalizeAnalyticsFilterValue(name, value);
}

/** 稳定筛选顺序（URL / 请求 / 缓存键共用）。 */
export function orderAnalyticsFilters(filters: AnalyticsFilters): AnalyticsFilters {
  const ordered: AnalyticsFilters = {};
  for (const name of ANALYTICS_FILTER_NAMES) {
    const value = filters[name];
    if (value !== undefined && value !== '') ordered[name] = value;
  }
  return ordered;
}

/** overview 只接受对象筛选（服务端拒绝 country/region/device）。 */
export function pickOverviewFilters(filters: AnalyticsFilters): AnalyticsFilters {
  const picked: AnalyticsFilters = {};
  for (const name of PUBLIC_OVERVIEW_FILTERS) {
    const value = filters[name];
    if (value !== undefined && value !== '') picked[name] = value;
  }
  return picked;
}

/**
 * 解析 URL。返回解析后的状态 + 被丢弃参数的 issue 列表。
 *
 * 非法值不伪造：range=999d 使用默认 30d 并在 issue 中记录，随后 URL 被规范化，
 * 用户能从地址栏和 `urlIssues` 看到「条件没有生效」。
 */
export function parseAnalyticsUrl(search: string, scope: AnalyticsScope): ParsedAnalyticsUrl {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const issues: AnalyticsUrlIssue[] = [];

  let range: AnalyticsRange = DEFAULT_ANALYTICS_RANGE;
  const rawRange = params.get('range');
  if (rawRange !== null && rawRange !== '') {
    if (RANGE_VALUES.includes(rawRange)) range = rawRange as AnalyticsRange;
    else issues.push({ param: 'range', value: rawRange, code: 'INVALID_RANGE' });
  }

  const filters: AnalyticsFilters = {};
  for (const name of ANALYTICS_FILTER_NAMES) {
    const raw = params.get(name);
    if (raw === null) continue;
    const value = raw.trim();
    if (!value) continue;
    if (scope === 'public' && !isPublicOverviewFilter(name)) {
      issues.push({ param: name, value, code: 'ROLE_FILTER_IGNORED' });
      continue;
    }
    const normalized = normalizeUrlFilter(name, value);
    if (normalized === null) {
      issues.push({ param: name, value, code: 'INVALID_FILTER' });
      continue;
    }
    filters[name] = normalized;
  }
  if (filters.postId !== undefined && filters.path !== undefined) {
    // 服务端对 postId+path 冲突返回 400；这里失败关闭（丢弃双方）而不是发一个必然失败的请求。
    issues.push({ param: 'postId', value: filters.postId, code: 'INVALID_FILTER' });
    issues.push({ param: 'path', value: filters.path, code: 'INVALID_FILTER' });
    delete filters.postId;
    delete filters.path;
  }
  // country 与 region 必须一致（region 是 country|region_code 汇总键）：不一致就是
  // 客户端参数错误，服务端 400。这里丢弃 region（保留合法的 country）并记录 issue。
  if (filters.country !== undefined && filters.region !== undefined && !isCountryRegionConsistent(filters)) {
    issues.push({ param: 'region', value: filters.region, code: 'INVALID_FILTER' });
    delete filters.region;
  }

  let dimension: AnalyticsDimension | undefined;
  let explicitDimension = false;
  let page = DEFAULT_ANALYTICS_PAGE;
  let limit = DEFAULT_ANALYTICS_LIMIT;

  if (scope === 'admin') {
    dimension = DEFAULT_ADMIN_DIMENSION;
    const rawDimension = params.get('dimension');
    if (rawDimension !== null && rawDimension !== '') {
      if (DIMENSION_VALUES.includes(rawDimension)) {
        dimension = rawDimension as AnalyticsDimension;
        explicitDimension = true;
      } else {
        issues.push({ param: 'dimension', value: rawDimension, code: 'INVALID_FILTER' });
      }
    }

    const rawPage = params.get('page');
    if (rawPage !== null && rawPage !== '') {
      const parsed = readPositiveInt(rawPage);
      if (parsed !== null && parsed >= 1 && parsed <= MAX_ANALYTICS_PAGE) page = parsed;
      else issues.push({ param: 'page', value: rawPage, code: 'INVALID_FILTER' });
    }

    const rawLimit = params.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      const parsed = readPositiveInt(rawLimit);
      if (parsed !== null && parsed >= 1) limit = Math.min(parsed, MAX_ANALYTICS_LIMIT);
      else issues.push({ param: 'limit', value: rawLimit, code: 'INVALID_FILTER' });
    }
  } else {
    // 公开页不提供下钻/分页：这些参数不属于公开白名单。
    for (const name of ['dimension', 'page', 'limit'] as const) {
      const raw = params.get(name);
      if (raw !== null && raw !== '') issues.push({ param: name, value: raw, code: 'ADMIN_ONLY_PARAM' });
    }
  }

  // post / path 是两个互斥分区（服务端 `dimensionFilterConflict`）：
  // - URL 显式写了 dimension：以 dimension 为准，丢掉与它冲突的筛选并记录 issue；
  // - URL 没写 dimension：由筛选推导维度（path → path、postId → post），
  //   这样初始链接与 setFilter 的规则一致，不会一进来就发一个必然 400 的请求。
  // 清除筛选不反向切维度（清掉 path 后仍可按 path 下钻）。
  if (scope === 'admin') {
    if (filters.path !== undefined && dimension === 'post' && explicitDimension) {
      issues.push({ param: 'path', value: filters.path, code: 'DIMENSION_FILTER_CONFLICT' });
      delete filters.path;
    }
    if (filters.postId !== undefined && dimension === 'path' && explicitDimension) {
      issues.push({ param: 'postId', value: filters.postId, code: 'DIMENSION_FILTER_CONFLICT' });
      delete filters.postId;
    }
    if (!explicitDimension) {
      if (filters.path !== undefined) dimension = 'path';
      else if (filters.postId !== undefined) dimension = 'post';
    }
  }

  return {
    query: {
      range,
      filters: orderAnalyticsFilters(filters),
      dimension,
      page,
      limit,
      compare: DEFAULT_ANALYTICS_COMPARE,
    },
    issues,
  };
}

/** 规范 URL：只写白名单参数，缺省值不落 URL（避免每次加载都多一条历史）。 */
export function buildAnalyticsSearch(query: AnalyticsQueryState, scope: AnalyticsScope): string {
  const params = new URLSearchParams();
  if (query.range !== DEFAULT_ANALYTICS_RANGE) params.set('range', query.range);
  for (const name of ANALYTICS_FILTER_NAMES) {
    if (scope === 'public' && !isPublicOverviewFilter(name)) continue;
    const value = query.filters[name];
    if (value !== undefined && value !== '') params.set(name, value);
  }
  if (scope === 'admin') {
    if (query.dimension && query.dimension !== DEFAULT_ADMIN_DIMENSION) {
      params.set('dimension', query.dimension);
    }
    if (query.page !== DEFAULT_ANALYTICS_PAGE) params.set('page', String(query.page));
    if (query.limit !== DEFAULT_ANALYTICS_LIMIT) params.set('limit', String(query.limit));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function writeAnalyticsUrl(query: AnalyticsQueryState, scope: AnalyticsScope, mode: 'push' | 'replace'): void {
  if (typeof window === 'undefined') return;
  const search = buildAnalyticsSearch(query, scope);
  if ((window.location.search || '') === search) return;
  const url = `${window.location.pathname}${search}${window.location.hash}`;
  if (mode === 'push') window.history.pushState(null, '', url);
  else window.history.replaceState(null, '', url);
}

function readText(source: unknown, key: string): string {
  if (!source || typeof source !== 'object') return '';
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function readPositiveSeconds(source: unknown): number | null {
  if (!source || typeof source !== 'object') return null;
  const record = source as Record<string, unknown>;
  for (const key of ['retryAfterSeconds', 'retryAfter']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.ceil(value);
  }
  return null;
}

/** 把任意失败收敛成结构化错误（保留服务端 code，供能力提示与 step-up 重验）。 */
function toSectionError(err: unknown): AnalyticsError {
  if (!err || typeof err !== 'object') {
    return {
      name: 'AnalyticsRequestError',
      message: String(err),
      code: 'UNKNOWN',
      status: 0,
      detail: '',
      retryAfterSeconds: null,
    };
  }
  const record = err as Record<string, unknown>;
  const response = record.response;
  const data = record.data;
  const nested = response && typeof response === 'object'
    ? (response as Record<string, unknown>).data
    : undefined;
  const status = typeof record.status === 'number' ? record.status : 0;
  const code = readText(record, 'code')
    || readText(response, 'code')
    || readText(data, 'code')
    || readText(nested, 'code')
    || STATUS_CODES[status]
    || 'UNKNOWN';
  const detail = readText(record, 'detail')
    || readText(response, 'detail')
    || readText(data, 'detail')
    || readText(nested, 'detail');
  const message = typeof record.message === 'string' && record.message ? record.message : code;
  const retryAfterSeconds = readPositiveSeconds(record)
    ?? readPositiveSeconds(response)
    ?? readPositiveSeconds(data)
    ?? readPositiveSeconds(nested);
  return { name: 'AnalyticsRequestError', message, code, status, detail, retryAfterSeconds };
}

function validFilterValue(name: AnalyticsFilterName, value: string): string | null {
  return normalizeUrlFilter(name, value);
}

/** 设置 postId 自动切到 post 维度，设置 path 自动切到 path 维度（服务端互斥分区）。 */
function dimensionForFilter(name: AnalyticsFilterName): AnalyticsDimension | null {
  if (name === 'postId') return 'post';
  if (name === 'path') return 'path';
  return null;
}

/** 公开页筛选防抖：文本输入逐字变化不应逐字发请求。立即动作（范围/清除）不受影响。 */
const PUBLIC_FILTER_DEBOUNCE_MS = 250;

export function useAnalytics({ scope }: UseAnalyticsOptions): UseAnalyticsResult {
  // SSR 与客户端首次渲染必须产出同一份状态：渲染期读 window.location 会让服务端
  // （空 search）与客户端（带参数 URL）不一致，触发 hydration mismatch。
  // 首屏一律用稳定默认值，真实 URL 在挂载后的 effect 中解析（再 replace 规范化）。
  const [initial] = useState(() => parseAnalyticsUrl('', scope));
  const [query, setQuery] = useState<AnalyticsQueryState>(initial.query);
  const queryRef = useRef<AnalyticsQueryState>(initial.query);
  const [urlIssues, setUrlIssues] = useState<AnalyticsUrlIssue[]>([]);
  /**
   * 已为哪个 scope 完成 URL 解析（null = 首屏尚未解析）。
   * 数据 effect 只在 parsedScope === scope 时发请求：它同时承担「首屏等待」
   * 和「scope 切换过渡渲染不得用旧筛选取数」两个职责。
   */
  const [parsedScope, setParsedScope] = useState<AnalyticsScope | null>(null);

  const [overview, setOverview] = useState<AnalyticsOverview | null>(null);
  const [drilldown, setDrilldown] = useState<AnalyticsDrilldown | null>(null);
  const [overviewStatus, setOverviewStatus] = useState<AnalyticsSectionStatus>('loading');
  const [drilldownStatus, setDrilldownStatus] = useState<AnalyticsSectionStatus>(() =>
    scope === 'admin' && initial.query.dimension ? 'loading' : 'idle',
  );
  const [overviewError, setOverviewError] = useState<AnalyticsError | null>(null);
  const [drilldownError, setDrilldownError] = useState<AnalyticsError | null>(null);

  const [overviewToken, setOverviewToken] = useState(0);
  const [drilldownToken, setDrilldownToken] = useState(0);
  const overviewRequestId = useRef(0);
  const drilldownRequestId = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFiltersRef = useRef<AnalyticsFilters | null>(null);

  const applyQuery = useCallback(
    (patch: Partial<AnalyticsQueryState>, mode: 'push' | 'replace' = 'push', issues: AnalyticsUrlIssue[] = []) => {
      const next: AnalyticsQueryState = {
        ...queryRef.current,
        ...patch,
        filters: orderAnalyticsFilters(patch.filters ?? queryRef.current.filters),
      };
      queryRef.current = next;
      setQuery(next);
      // 用户动作会重写查询：上一轮从 URL 解析出来的非法值 issue 不再适用，
      // 必须清空（“非法值清除后旧 issue 清空”），除非本次动作本身产生了新 issue。
      setUrlIssues(issues);
      writeAnalyticsUrl(next, scope, mode);
    },
    [scope],
  );

  /** 取消并取出待生效的公开筛选（立即动作合并；popstate 丢弃，URL 才是事实来源）。 */
  const takePendingFilters = useCallback((): AnalyticsFilters | null => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const pending = pendingFiltersRef.current;
    pendingFiltersRef.current = null;
    return pending;
  }, []);

  // 卸载时取消未触发的防抖，避免定时器在组件消失后改状态。
  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    },
    [],
  );

  // 首屏 / scope 切换：解析真实 URL（只在客户端 effect 中做，渲染期不读 window），
  // 以 URL 为唯一事实来源重建 query，再用 replace 规范化地址栏（不新增历史条目）。
  // scope 从 admin 切到 public 时，管理筛选会在 parse 阶段被丢弃并记录 issue，
  // 公开请求永远不会带上 country/region/device。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    // 切换 scope 时丢弃尚未触发的公开输入防抖：地址栏内容优先。
    takePendingFilters();
    const parsed = parseAnalyticsUrl(currentSearch(), scope);
    queryRef.current = parsed.query;
    setQuery(parsed.query);
    setUrlIssues(parsed.issues);
    writeAnalyticsUrl(parsed.query, scope, 'replace');
    setParsedScope(scope);
  }, [scope, takePendingFilters]);

  // 前进/后退：URL 是唯一事实来源，恢复后不重复写回。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      // 后退时丢弃尚未触发的防抖：地址栏内容优先，避免旧输入覆盖历史状态。
      takePendingFilters();
      const parsed = parseAnalyticsUrl(window.location.search || '', scope);
      queryRef.current = parsed.query;
      setQuery(parsed.query);
      setUrlIssues(parsed.issues);
      writeAnalyticsUrl(parsed.query, scope, 'replace');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [scope, takePendingFilters]);

  const overviewFilters = useMemo(() => pickOverviewFilters(query.filters), [query.filters]);
  const overviewKey = `${query.range}|${JSON.stringify(overviewFilters)}`;

  useEffect(() => {
    // 首屏 URL 解析完成前、以及 scope 切换的过渡渲染，不拿旧筛选取数。
    if (parsedScope !== scope) return;
    const controller = new AbortController();
    const requestId = overviewRequestId.current + 1;
    overviewRequestId.current = requestId;
    setOverviewStatus('loading');
    setOverviewError(null);

    const state = queryRef.current;
    const request: AnalyticsQuery = {
      range: state.range,
      filters: pickOverviewFilters(state.filters),
      compare: DEFAULT_ANALYTICS_COMPARE,
    };

    analyticsService
      .overview(request, { signal: controller.signal })
      .then((data) => {
        // 卸载/取消后绝不 setState：requestId 变更或 signal 已中止都直接丢弃。
        if (requestId !== overviewRequestId.current || controller.signal.aborted) return;
        setOverview(data);
        setOverviewStatus('ready');
      })
      .catch((err: unknown) => {
        if (
          requestId !== overviewRequestId.current
          || controller.signal.aborted
          || isAnalyticsCancellation(err)
        ) {
          return;
        }
        setOverviewError(toSectionError(err));
        setOverviewStatus('error');
        if (scope === 'admin') notifyStepUpExpired(err);
      });

    return () => controller.abort();
  }, [overviewKey, overviewToken, scope, parsedScope]);

  const drilldownEnabled = scope === 'admin' && query.dimension !== undefined;
  const drilldownKey = drilldownEnabled
    ? `${query.range}|${JSON.stringify(query.filters)}|${query.dimension}|${query.page}|${query.limit}`
    : 'disabled';

  useEffect(() => {
    if (drilldownKey === 'disabled') {
      // 维度被清空：让仍在路上的旧响应失效，状态回到 idle。
      drilldownRequestId.current += 1;
      setDrilldownStatus('idle');
      setDrilldownError(null);
      return;
    }
    if (parsedScope !== scope) return;
    const controller = new AbortController();
    const requestId = drilldownRequestId.current + 1;
    drilldownRequestId.current = requestId;
    setDrilldownStatus('loading');
    setDrilldownError(null);

    const state = queryRef.current;
    const request: AnalyticsQuery = {
      range: state.range,
      filters: state.filters,
      dimension: state.dimension,
      page: state.page,
      limit: state.limit,
      compare: DEFAULT_ANALYTICS_COMPARE,
    };

    analyticsService
      .drilldown(request, { signal: controller.signal })
      .then((data) => {
        if (requestId !== drilldownRequestId.current || controller.signal.aborted) return;
        setDrilldown(data);
        setDrilldownStatus('ready');
      })
      .catch((err: unknown) => {
        if (
          requestId !== drilldownRequestId.current
          || controller.signal.aborted
          || isAnalyticsCancellation(err)
        ) {
          return;
        }
        setDrilldownError(toSectionError(err));
        setDrilldownStatus('error');
        notifyStepUpExpired(err);
      });

    return () => controller.abort();
  }, [drilldownKey, drilldownToken, scope, parsedScope]);

  const setRange = useCallback(
    (range: AnalyticsRange) => {
      if (!RANGE_VALUES.includes(range)) {
        setUrlIssues([{ param: 'range', value: String(range), code: 'INVALID_RANGE' }]);
        return;
      }
      // 立即动作不丢用户刚输入、尚在防抖中的筛选。
      const pending = takePendingFilters();
      applyQuery({
        range,
        page: DEFAULT_ANALYTICS_PAGE,
        ...(pending ? { filters: orderAnalyticsFilters(pending) } : {}),
      });
    },
    [applyQuery, takePendingFilters],
  );

  const setFilter = useCallback(
    (name: AnalyticsFilterName, value: string | null) => {
      // 公开范围绝不接收管理筛选（country / region / device）→ 既不请求也不写 URL。
      if (scope === 'public' && !isPublicOverviewFilter(name)) return;
      // 连续输入时基于「未生效的待定筛选」累积，而不是回退到上一次已提交状态。
      const base = pendingFiltersRef.current ?? queryRef.current.filters;
      const nextFilters: AnalyticsFilters = { ...base };
      const trimmed = value === null ? '' : String(value).trim();
      if (!trimmed) {
        delete nextFilters[name];
      } else {
        const normalized = validFilterValue(name, trimmed);
        if (normalized === null) {
          // 非法筛选值不静默丢弃：记录 issue，让 UI 能解释「条件没有生效」。
          setUrlIssues([{ param: name, value: trimmed, code: 'INVALID_FILTER' }]);
          return;
        }
        nextFilters[name] = normalized;
        // postId 与 path 互斥（服务端 400），设置一侧时清掉另一侧。
        if (name === 'postId') delete nextFilters.path;
        if (name === 'path') delete nextFilters.postId;
      }

      const patch: Partial<AnalyticsQueryState> = {
        filters: nextFilters,
        page: DEFAULT_ANALYTICS_PAGE,
      };
      // 维度必须跟随对象筛选，否则 post 维度 + path 筛选（或反之）必然 400。
      // 只清除筛选时不反向切维度（清掉 path 后仍可按 path 下钻）。
      if (scope === 'admin' && trimmed) {
        const dimension = dimensionForFilter(name);
        if (dimension) patch.dimension = dimension;
      }

      if (scope === 'public') {
        // 公开页的筛选来自文本输入：约 250ms 内只保留最后一次，避免逐字请求。
        // overview 请求不带 dimension（public scope 下 dimension 永远 undefined）。
        pendingFiltersRef.current = nextFilters;
        if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = setTimeout(() => {
          debounceTimerRef.current = null;
          const filters = pendingFiltersRef.current;
          pendingFiltersRef.current = null;
          if (filters) applyQuery({ filters, page: DEFAULT_ANALYTICS_PAGE });
        }, PUBLIC_FILTER_DEBOUNCE_MS);
        return;
      }

      applyQuery(patch);
    },
    [applyQuery, scope],
  );

  const clearFilters = useCallback(() => {
    // 清除是立即动作：丢弃挂起的防抖输入，避免 250ms 后又被旧值覆盖。
    takePendingFilters();
    applyQuery({ filters: {}, page: DEFAULT_ANALYTICS_PAGE });
  }, [applyQuery, takePendingFilters]);

  const setDimension = useCallback(
    (dimension: AnalyticsDimension) => {
      if (scope !== 'admin') return;
      if (!DIMENSION_VALUES.includes(dimension)) {
        setUrlIssues([{ param: 'dimension', value: String(dimension), code: 'INVALID_FILTER' }]);
        return;
      }
      applyQuery({ dimension, page: DEFAULT_ANALYTICS_PAGE });
    },
    [applyQuery, scope],
  );

  const setPage = useCallback(
    (page: number) => {
      if (scope !== 'admin') return;
      if (!Number.isInteger(page) || page < 1 || page > MAX_ANALYTICS_PAGE) {
        setUrlIssues([{ param: 'page', value: String(page), code: 'INVALID_FILTER' }]);
        return;
      }
      applyQuery({ page });
    },
    [applyQuery, scope],
  );

  const setLimit = useCallback(
    (limit: number) => {
      if (scope !== 'admin') return;
      // 非法 limit（<1 / 非整数）不能静默改成 1：那会让 UI 显示的值与实际请求不一致，
      // 用户也看不到「你的输入无效」。记录 issue 并保持原值。
      if (!Number.isInteger(limit) || limit < 1) {
        setUrlIssues([{ param: 'limit', value: String(limit), code: 'INVALID_FILTER' }]);
        return;
      }
      // 超过上限按服务端口径截断到 100（后端不报错，前端保持同一口径）。
      applyQuery({ limit: Math.min(limit, MAX_ANALYTICS_LIMIT), page: DEFAULT_ANALYTICS_PAGE });
    },
    [applyQuery, scope],
  );

  const retryOverview = useCallback(() => setOverviewToken((token) => token + 1), []);
  const retryDrilldown = useCallback(() => setDrilldownToken((token) => token + 1), []);
  const retry = useCallback(() => {
    setOverviewToken((token) => token + 1);
    setDrilldownToken((token) => token + 1);
  }, []);

  const activeFilterCount = ANALYTICS_FILTER_NAMES.reduce(
    (count, name) => (query.filters[name] ? count + 1 : count),
    0,
  );

  return {
    scope,
    query,
    overview,
    drilldown,
    overviewStatus,
    drilldownStatus,
    overviewError,
    drilldownError,
    loading: overviewStatus === 'loading',
    error: overviewError,
    urlIssues,
    activeFilterCount,
    setRange,
    setFilter,
    clearFilters,
    setDimension,
    setPage,
    setLimit,
    retryOverview,
    retryDrilldown,
    retry,
  };
}
