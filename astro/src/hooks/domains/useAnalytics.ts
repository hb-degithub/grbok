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
 * - **下钻是显式能力，不是首屏副作用**：只有用户点「进入分析 / 维度项」或用带
 *   `dimension`（/对象筛选）的链接进入时才请求 drilldown。admin 总览首屏绝不
 *   自动打 step-up 接口，也就不会自己弹出二次验证；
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
  dimensionFilterConflicts,
  isAnalyticsCancellation,
  isCountryRegionConsistent,
  normalizeAnalyticsCompareValue,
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
  /**
   * 下钻是否被显式激活。`false` 时 drilldown 状态恒为 `idle`、绝不发请求
   * （首屏不自动弹 step-up）；激活态由 URL 的 `dimension` / 对象筛选表达，
   * 刷新、复制链接、后退都能恢复。
   */
  drilldownActive: boolean;
  /** 显式进入某个维度的下钻（「进入分析」/维度项点击）。 */
  activateDrilldown: (dimension?: AnalyticsDimension) => void;
  /** 退出下钻：清空筛选回到 idle 并停止请求（保持时间范围与环比开关）。 */
  deactivateDrilldown: () => void;
  setRange: (range: AnalyticsRange) => void;
  setFilter: (name: AnalyticsFilterName, value: string | null) => void;
  clearFilters: () => void;
  setDimension: (dimension: AnalyticsDimension) => void;
  setPage: (page: number) => void;
  setLimit: (limit: number) => void;
  /**
   * 环比开关（后台工作台）：admin canonical URL 显式写 `compare=1` / `compare=0`；
   * 公开页没有这个开关，调用会被拒绝并记录 `ADMIN_ONLY_PARAM` issue。
   */
  setCompare: (enabled: boolean) => void;
  retryOverview: () => void;
  retryDrilldown: () => void;
  retry: () => void;
}

export interface ParsedAnalyticsUrl {
  query: AnalyticsQueryState;
  issues: AnalyticsUrlIssue[];
  /**
   * URL 是否表达了「我要下钻」：显式 `dimension`，或对象/管理维度筛选。
   * 只有它才允许发 drilldown 请求——普通总览链接不会在首屏触发 step-up。
   */
  drilldownActive: boolean;
}

/**
 * 哪些筛选值意味着「用户已经选中了某个维度对象」。
 *
 * `referrerOrigin` 不在其中：它同时是公开 overview 允许的对象筛选，
 * 单看一个来源链接只是「筛过总览」，不是下钻意图。
 */
const DRILLDOWN_ACTIVATING_FILTERS: readonly AnalyticsFilterName[] = [
  'postId',
  'path',
  'country',
  'region',
  'device',
];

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

  // compare 默认开启：只有显式 0/false 才关闭；未知写法丢弃并记录 issue，
  // 绝不把「看起来像布尔」的任意字符串当成 true。
  let compare = DEFAULT_ANALYTICS_COMPARE;
  const rawCompare = params.get('compare');
  if (rawCompare !== null && rawCompare !== '') {
    const normalized = normalizeAnalyticsCompareValue(rawCompare);
    if (normalized === null) issues.push({ param: 'compare', value: rawCompare, code: 'INVALID_FILTER' });
    else compare = normalized;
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
    if (explicitDimension) {
      // 与 setDimension 共用 DIMENSION_FILTER_CONFLICTS，规则不可能漂移。
      for (const name of dimensionFilterConflicts(dimension, filters)) {
        issues.push({ param: name, value: String(filters[name]), code: 'DIMENSION_FILTER_CONFLICT' });
        delete filters[name];
      }
    } else if (filters.path !== undefined) {
      dimension = 'path';
    } else if (filters.postId !== undefined) {
      dimension = 'post';
    }
  }

  // 下钻激活态：显式 dimension，或已经选中了某个维度对象（postId / path /
  // country / region / device）。没有这两类信号的普通总览链接保持 idle，
  // 首屏不会为它请求 step-up 接口。
  let drilldownActive = false;
  if (scope === 'admin') {
    drilldownActive = explicitDimension
      || DRILLDOWN_ACTIVATING_FILTERS.some((name) => filters[name] !== undefined);
  }

  return {
    query: {
      range,
      filters: orderAnalyticsFilters(filters),
      dimension,
      page,
      limit,
      compare,
    },
    issues,
    drilldownActive,
  };
}

export interface BuildAnalyticsSearchOptions {
  /**
   * 下钻激活态。admin canonical 里：
   * - `true` ⇒ 显式写 `dimension`（**包括默认的 post**），因为「正在下钻」
   *   必须能从地址栏恢复；刷新 / 复制链接 / 后退都得到同一下钻上下文；
   * - `false` ⇒ 不写 dimension / page / limit，只保留总览条件。
   *
   * 不传时退化为旧语义（有 dimension 就写），保证导出的纯函数仍可独立使用。
   */
  drilldownActive?: boolean;
}

/** 规范 URL：只写白名单参数，缺省值不落 URL（避免每次加载都多一条历史）。 */
export function buildAnalyticsSearch(
  query: AnalyticsQueryState,
  scope: AnalyticsScope,
  options: BuildAnalyticsSearchOptions = {},
): string {
  const params = new URLSearchParams();
  if (query.range !== DEFAULT_ANALYTICS_RANGE) params.set('range', query.range);
  // 环比是「显式状态」而不是「缺省值」：
  // - 后台 canonical 永远写 `compare=1`（开启）/ `compare=0`（关闭）——
  //   Task 9 canonical 链接要求地址栏能直接看出环比是否开启，刷新/后退/复制
  //   链接都不允许被 normalize 静默删掉 `compare=1`；
  // - 公开页允许省略开启态（服务端 overview 缺省不比较，产品上公开页默认开启），
  //   但关闭态必须保留 `compare=0`：否则用户主动关闭会被地址栏抹掉，
  //   UI 只能把「已关闭」误报成「暂无可比历史」。
  // 两种 scope 的 `compare=0` 语义完全一致，canonical 解析 accept 1/0（含
  // true/false/on/off/previous 别名），写回统一收敛到 1 / 0 / 省略。
  if (scope === 'admin') params.set('compare', query.compare ? '1' : '0');
  else if (query.compare === false) params.set('compare', '0');
  for (const name of ANALYTICS_FILTER_NAMES) {
    if (scope === 'public' && !isPublicOverviewFilter(name)) continue;
    const value = query.filters[name];
    if (value !== undefined && value !== '') params.set(name, value);
  }
  if (scope === 'admin') {
    const drilldownActive = options.drilldownActive ?? query.dimension !== undefined;
    if (drilldownActive && query.dimension) {
      // 默认维度 post 也要写：激活态是 URL 状态，删掉它刷新后就退回 idle 了。
      params.set('dimension', query.dimension);
    }
    if (drilldownActive) {
      if (query.page !== DEFAULT_ANALYTICS_PAGE) params.set('page', String(query.page));
      if (query.limit !== DEFAULT_ANALYTICS_LIMIT) params.set('limit', String(query.limit));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function writeAnalyticsUrl(
  query: AnalyticsQueryState,
  scope: AnalyticsScope,
  mode: 'push' | 'replace',
  drilldownActive?: boolean,
): void {
  if (typeof window === 'undefined') return;
  const search = buildAnalyticsSearch(query, scope, { drilldownActive });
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

/**
 * country / region 自洽化（region 汇总键是 `country|code`，不一致服务端必 400
 * COUNTRY_REGION_MISMATCH）。
 *
 * 新设置的一侧优先：设置 country 丢弃前缀不符的 region；设置 region 丢弃前缀
 * 不符的 country（region 自带国家前缀，是更具体的那一侧）。其它筛选变化若发现
 * 历史不自洽，按 URL 解析规则丢弃 region。返回被丢弃值的 issue，绝不静默消失。
 */
export function reconcileCountryRegionFilters(
  filters: AnalyticsFilters,
  changed: AnalyticsFilterName,
): AnalyticsUrlIssue[] {
  if (filters.country === undefined || filters.region === undefined) return [];
  if (isCountryRegionConsistent(filters)) return [];
  const issues: AnalyticsUrlIssue[] = [];
  if (changed === 'region') {
    issues.push({ param: 'country', value: filters.country, code: 'INVALID_FILTER' });
    delete filters.country;
  } else {
    issues.push({ param: 'region', value: filters.region, code: 'INVALID_FILTER' });
    delete filters.region;
  }
  return issues;
}

/** 公开页筛选防抖：文本输入逐字变化不应逐字发请求。立即动作（范围/清除）不受影响。 */
const PUBLIC_FILTER_DEBOUNCE_MS = 250;

/**
 * 数据分区：把「哪个 scope 产生的数据」和状态绑在一起。
 *
 * scope 切换的那一帧渲染里，hook 不能把上一个 scope 的 overview/drilldown
 * 交给 UI——admin 的 topDevices 数组与精确 geo 对 public 是越权数据。
 * 派生值按 scope 过滤，effect 之后再物理清空，双保险。
 */
interface AnalyticsSectionState<T> {
  scope: AnalyticsScope;
  status: AnalyticsSectionStatus;
  data: T | null;
  error: AnalyticsError | null;
}

export function useAnalytics({ scope }: UseAnalyticsOptions): UseAnalyticsResult {
  // SSR 与客户端首次渲染必须产出同一份状态：渲染期读 window.location 会让服务端
  // （空 search）与客户端（带参数 URL）不一致，触发 hydration mismatch。
  // 首屏一律用稳定默认值，真实 URL 在挂载后的 effect 中解析（再 replace 规范化）。
  const [initial] = useState(() => parseAnalyticsUrl('', scope));
  const [query, setQuery] = useState<AnalyticsQueryState>(initial.query);
  const queryRef = useRef<AnalyticsQueryState>(initial.query);
  const [urlIssues, setUrlIssues] = useState<AnalyticsUrlIssue[]>([]);
  /**
   * 下钻激活态：首屏默认 idle（SSR 与客户端一致），真实 URL 在挂载后解析。
   * `drilldownActiveRef` 供同步写入 URL 使用，避免闭包拿到上一帧的 state。
   */
  const [drilldownActive, setDrilldownActive] = useState<boolean>(initial.drilldownActive);
  const drilldownActiveRef = useRef<boolean>(initial.drilldownActive);
  /**
   * 已为哪个 scope 完成 URL 解析（null = 首屏尚未解析）。
   * 数据 effect 只在 parsedScope === scope 时发请求：它同时承担「首屏等待」
   * 和「scope 切换过渡渲染不得用旧筛选取数」两个职责。
   */
  const [parsedScope, setParsedScope] = useState<AnalyticsScope | null>(null);

  const [overviewSection, setOverviewSection] = useState<AnalyticsSectionState<AnalyticsOverview>>(() => ({
    scope,
    status: 'loading',
    data: null,
    error: null,
  }));
  const [drilldownSection, setDrilldownSection] = useState<AnalyticsSectionState<AnalyticsDrilldown>>(() => ({
    scope,
    // 只有带显式下钻信号的初始 URL 才预置 loading；否则保持 idle 不取数。
    status: scope === 'admin' && initial.drilldownActive && initial.query.dimension ? 'loading' : 'idle',
    data: null,
    error: null,
  }));
  /**
   * 已经为哪个 scope 初始化过数据分区。scope 变化时同步重置分区，
   * 保证切回旧 scope 也不会先闪出一份旧数据。
   */
  const sectionScopeRef = useRef<AnalyticsScope>(scope);

  const [overviewToken, setOverviewToken] = useState(0);
  const [drilldownToken, setDrilldownToken] = useState(0);
  const overviewRequestId = useRef(0);
  const drilldownRequestId = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFiltersRef = useRef<AnalyticsFilters | null>(null);
  /** 待生效筛选里被拒绝值的 issue：防抖定时器触发时必须合并，不能被清空。 */
  const pendingIssuesRef = useRef<AnalyticsUrlIssue[]>([]);

  const applyQuery = useCallback(
    (
      patch: Partial<AnalyticsQueryState>,
      mode: 'push' | 'replace' = 'push',
      issues: AnalyticsUrlIssue[] = [],
      nextActive?: boolean,
    ) => {
      const next: AnalyticsQueryState = {
        ...queryRef.current,
        ...patch,
        filters: orderAnalyticsFilters(patch.filters ?? queryRef.current.filters),
      };
      // 激活态与 query 同步落盘：URL 写入必须带上本次动作后的激活态，
      // 否则 deactivate 会被旧的 ref 值写回 dimension。
      const active = nextActive === undefined ? drilldownActiveRef.current : nextActive;
      queryRef.current = next;
      drilldownActiveRef.current = active;
      setQuery(next);
      setDrilldownActive(active);
      // 用户动作会重写查询：上一轮从 URL 解析出来的非法值 issue 不再适用，
      // 必须清空（“非法值清除后旧 issue 清空”），除非本次动作本身产生了新 issue。
      setUrlIssues(issues);
      writeAnalyticsUrl(next, scope, mode, active);
    },
    [scope],
  );

  /**
   * 取消并取出待生效的公开筛选 + 其中被拒绝值的 issue。
   * 立即动作合并筛选时一并合并 issue（否则用户看到的「条件无效」提示会莫名消失）；
   * popstate 丢弃（URL 是事实来源）。
   */
  const takePendingFilters = useCallback((): {
    filters: AnalyticsFilters | null;
    issues: AnalyticsUrlIssue[];
  } => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const filters = pendingFiltersRef.current;
    const issues = pendingIssuesRef.current;
    pendingFiltersRef.current = null;
    pendingIssuesRef.current = [];
    return { filters, issues };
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
    drilldownActiveRef.current = parsed.drilldownActive;
    setQuery(parsed.query);
    setDrilldownActive(parsed.drilldownActive);
    setUrlIssues(parsed.issues);
    writeAnalyticsUrl(parsed.query, scope, 'replace', parsed.drilldownActive);
    setParsedScope(scope);
    // scope 变化：立即把数据分区切到新 scope（清空旧数据 + 回到 loading/idle），
    // 过渡帧不会再把 admin 的 topDevices / 精确 geo 交给 public UI；
    // 同时 parsedScope 生效后数据 effect 会重新取数，不会卡在 loading。
    if (sectionScopeRef.current !== scope) {
      sectionScopeRef.current = scope;
      setOverviewSection({ scope, status: 'loading', data: null, error: null });
      setDrilldownSection({
        scope,
        status: scope === 'admin' && parsed.drilldownActive && parsed.query.dimension !== undefined
          ? 'loading'
          : 'idle',
        data: null,
        error: null,
      });
    }
  }, [scope, takePendingFilters]);

  // 前进/后退：URL 是唯一事实来源，恢复后不重复写回。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      // 后退时丢弃尚未触发的防抖：地址栏内容优先，避免旧输入覆盖历史状态。
      takePendingFilters();
      const parsed = parseAnalyticsUrl(window.location.search || '', scope);
      queryRef.current = parsed.query;
      drilldownActiveRef.current = parsed.drilldownActive;
      setQuery(parsed.query);
      setDrilldownActive(parsed.drilldownActive);
      setUrlIssues(parsed.issues);
      writeAnalyticsUrl(parsed.query, scope, 'replace', parsed.drilldownActive);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [scope, takePendingFilters]);

  const overviewFilters = useMemo(() => pickOverviewFilters(query.filters), [query.filters]);
  const overviewKey = `${query.range}|${query.compare ? '1' : '0'}|${JSON.stringify(overviewFilters)}`;

  useEffect(() => {
    // 首屏 URL 解析完成前、以及 scope 切换的过渡渲染，不拿旧筛选取数。
    if (parsedScope !== scope) return;
    const controller = new AbortController();
    const requestId = overviewRequestId.current + 1;
    overviewRequestId.current = requestId;
    // 同一 scope 内重新取数保留上一次成功数据（局部失败不整块清空）；
    // 跨 scope 时绝不沿用（那可能是越权数据）。
    setOverviewSection((prev) => ({
      scope,
      status: 'loading',
      data: prev.scope === scope ? prev.data : null,
      error: null,
    }));

    const state = queryRef.current;
    const request: AnalyticsQuery = {
      range: state.range,
      filters: pickOverviewFilters(state.filters),
      compare: state.compare,
    };

    analyticsService
      .overview(request, { signal: controller.signal })
      .then((data) => {
        // 卸载/取消后绝不 setState：requestId 变更或 signal 已中止都直接丢弃。
        if (requestId !== overviewRequestId.current || controller.signal.aborted) return;
        setOverviewSection({ scope, status: 'ready', data, error: null });
      })
      .catch((err: unknown) => {
        if (
          requestId !== overviewRequestId.current
          || controller.signal.aborted
          || isAnalyticsCancellation(err)
        ) {
          return;
        }
        const error = toSectionError(err);
        setOverviewSection((prev) => ({
          scope,
          status: 'error',
          data: prev.scope === scope ? prev.data : null,
          error,
        }));
        if (scope === 'admin') notifyStepUpExpired(err);
      });

    return () => controller.abort();
  }, [overviewKey, overviewToken, scope, parsedScope]);

  // 只有显式激活后才允许请求 drilldown：首屏总览不会自动打 step-up 接口。
  const drilldownEnabled = scope === 'admin' && drilldownActive && query.dimension !== undefined;
  const drilldownKey = drilldownEnabled
    ? `${query.range}|${query.compare ? '1' : '0'}|${JSON.stringify(query.filters)}|${query.dimension}|${query.page}|${query.limit}`
    : 'disabled';

  useEffect(() => {
    if (drilldownKey === 'disabled') {
      // 维度被清空 / 切到 public：让仍在路上的旧响应失效，状态回到 idle。
      drilldownRequestId.current += 1;
      setDrilldownSection((prev) => ({
        scope,
        status: 'idle',
        data: prev.scope === scope ? prev.data : null,
        error: null,
      }));
      return;
    }
    if (parsedScope !== scope) return;
    const controller = new AbortController();
    const requestId = drilldownRequestId.current + 1;
    drilldownRequestId.current = requestId;
    setDrilldownSection((prev) => ({
      scope,
      status: 'loading',
      data: prev.scope === scope ? prev.data : null,
      error: null,
    }));

    const state = queryRef.current;
    const request: AnalyticsQuery = {
      range: state.range,
      filters: state.filters,
      dimension: state.dimension,
      page: state.page,
      limit: state.limit,
      compare: state.compare,
    };

    analyticsService
      .drilldown(request, { signal: controller.signal })
      .then((data) => {
        if (requestId !== drilldownRequestId.current || controller.signal.aborted) return;
        setDrilldownSection({ scope, status: 'ready', data, error: null });
      })
      .catch((err: unknown) => {
        if (
          requestId !== drilldownRequestId.current
          || controller.signal.aborted
          || isAnalyticsCancellation(err)
        ) {
          return;
        }
        const error = toSectionError(err);
        setDrilldownSection((prev) => ({
          scope,
          status: 'error',
          data: prev.scope === scope ? prev.data : null,
          error,
        }));
        notifyStepUpExpired(err);
      });

    return () => controller.abort();
  }, [drilldownKey, drilldownToken, scope, parsedScope]);

  /**
   * 分区派生值：section 里记录的 scope 与当前 scope 不一致时一律不暴露
   * （过渡帧安全），并把状态投影成「马上会取数」的 loading / idle，避免卡住。
   */
  const overviewScopeMatches = overviewSection.scope === scope;
  const overview = overviewScopeMatches ? overviewSection.data : null;
  const overviewStatus: AnalyticsSectionStatus = overviewScopeMatches ? overviewSection.status : 'loading';
  const overviewError = overviewScopeMatches ? overviewSection.error : null;

  const drilldownScopeMatches = drilldownSection.scope === scope;
  const drilldown = drilldownScopeMatches ? drilldownSection.data : null;
  const drilldownError = drilldownScopeMatches ? drilldownSection.error : null;
  const drilldownStatus: AnalyticsSectionStatus = drilldownScopeMatches
    ? drilldownSection.status
    : (scope === 'admin' && drilldownActive && query.dimension !== undefined ? 'loading' : 'idle');

  const setRange = useCallback(
    (range: AnalyticsRange) => {
      if (!RANGE_VALUES.includes(range)) {
        setUrlIssues([{ param: 'range', value: String(range), code: 'INVALID_RANGE' }]);
        return;
      }
      // 立即动作不丢用户刚输入、尚在防抖中的筛选，以及其中被拒绝值的 issue。
      const pending = takePendingFilters();
      applyQuery(
        {
          range,
          page: DEFAULT_ANALYTICS_PAGE,
          ...(pending.filters ? { filters: orderAnalyticsFilters(pending.filters) } : {}),
        },
        'push',
        pending.issues,
      );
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
      const issues: AnalyticsUrlIssue[] = [];
      if (!trimmed) {
        delete nextFilters[name];
      } else {
        const normalized = validFilterValue(name, trimmed);
        if (normalized === null) {
          // 非法筛选值不静默丢弃：记录 issue，让 UI 能解释「条件没有生效」。
          const issue: AnalyticsUrlIssue = { param: name, value: trimmed, code: 'INVALID_FILTER' };
          setUrlIssues([issue]);
          if (scope === 'public') {
            // 挂起的防抖定时器稍后会整体重写 urlIssues：把这条新 issue 带过去合并，
            // 否则用户在 pending 期间输入的非法值会被 250ms 后的旧快照静默吞掉。
            pendingIssuesRef.current = [issue];
          }
          return;
        }
        nextFilters[name] = normalized;
        // postId 与 path 互斥（服务端 400），设置一侧时清掉另一侧。
        if (name === 'postId') delete nextFilters.path;
        if (name === 'path') delete nextFilters.postId;
        // country 与 region 必须一致：新设置的一侧优先，另一侧丢弃并记录 issue。
        // 这里绝不允许把不一致的一对交给 service（那是必然 400 COUNTRY_REGION_MISMATCH）。
        issues.push(...reconcileCountryRegionFilters(nextFilters, name));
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
        // 合法输入会覆盖掉之前待合并的非法 issue（用户已经改对了）。
        pendingIssuesRef.current = issues;
        if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = setTimeout(() => {
          debounceTimerRef.current = null;
          const filters = pendingFiltersRef.current;
          const pendingIssues = pendingIssuesRef.current;
          pendingFiltersRef.current = null;
          pendingIssuesRef.current = [];
          if (filters) applyQuery({ filters, page: DEFAULT_ANALYTICS_PAGE }, 'push', pendingIssues);
        }, PUBLIC_FILTER_DEBOUNCE_MS);
        return;
      }

      // 用户在管理范围里选中了某个对象筛选值 = 明确的维度项点击：只有「真正
      // 的对象 / 管理维度」才激活下钻。规则与 parseAnalyticsUrl 完全一致
      // （DRILLDOWN_ACTIVATING_FILTERS）：referrerOrigin 同时是公开 overview
      // 筛选，点「访问来源」总览只是筛总览，不能顺带打 step-up 接口；
      // 已激活时追加来源筛选则保留下钻状态（nextActive 传 undefined 不覆盖）。
      // 清除单个筛选（value 为空）同样不反向退出，避免「删掉一个筛选就丢失详情」。
      const activatesDrilldown = scope === 'admin'
        && trimmed !== ''
        && DRILLDOWN_ACTIVATING_FILTERS.includes(name);
      applyQuery(patch, 'push', issues, activatesDrilldown ? true : undefined);
    },
    [applyQuery, scope],
  );

  const clearFilters = useCallback(() => {
    // 清除是立即动作：丢弃挂起的防抖输入，避免 250ms 后又被旧值覆盖。
    // 清空筛选同时退出下钻：没有筛选就没有下钻上下文，回到 idle 并停止请求。
    // 维度必须一起重置回默认 post：否则 URL 清空后 UI 仍停在上一个维度
    // （例如包来源/页面），与「退出下钻」的状态不一致。
    takePendingFilters();
    const reset: Partial<AnalyticsQueryState> = {
      filters: {},
      page: DEFAULT_ANALYTICS_PAGE,
    };
    if (scope === 'admin') reset.dimension = DEFAULT_ADMIN_DIMENSION;
    applyQuery(reset, 'push', [], false);
  }, [applyQuery, scope, takePendingFilters]);

  /**
   * 显式进入下钻（「进入分析」按钮 / 维度项点击）。
   * 会写回 canonical URL（含默认维度 post），刷新/后退/复制链接都能恢复同一个上下文。
   */
  const activateDrilldown = useCallback(
    (dimension?: AnalyticsDimension) => {
      if (scope !== 'admin') {
        setUrlIssues([{ param: 'dimension', value: 'dimension', code: 'ADMIN_ONLY_PARAM' }]);
        return;
      }
      const requested = dimension ?? queryRef.current.dimension ?? DEFAULT_ADMIN_DIMENSION;
      if (!DIMENSION_VALUES.includes(requested)) {
        setUrlIssues([{ param: 'dimension', value: String(requested), code: 'INVALID_FILTER' }]);
        return;
      }
      const filters: AnalyticsFilters = { ...queryRef.current.filters };
      const issues: AnalyticsUrlIssue[] = [];
      // 与 setDimension 共用同一张冲突表：新维度决定对象分区，另一分区残留筛选会 400。
      for (const name of dimensionFilterConflicts(requested, filters)) {
        issues.push({ param: name, value: String(filters[name]), code: 'DIMENSION_FILTER_CONFLICT' });
        delete filters[name];
      }
      applyQuery(
        { dimension: requested, filters, page: DEFAULT_ANALYTICS_PAGE },
        'push',
        issues,
        true,
      );
    },
    [applyQuery, scope],
  );

  /**
   * 退出下钻：回到 idle 并停止请求。
   *
   * 同时清空筛选——否则 URL 里残留的管理筛选（country / region / device）在刷新后
   * 会被解析成新的下钻意图，用户「退出」后一刷新又被拉回下钻并可能再弹 step-up。
   */
  const deactivateDrilldown = useCallback(() => {
    if (scope !== 'admin') return;
    takePendingFilters();
    // 退出必须同时把维度复位到默认 post 并清空筛选：只清激活态会让维度停留在
    // 上一个对象（referrer/path/...），UI 看起来「退出了」但上下文没退。
    applyQuery(
      { filters: {}, page: DEFAULT_ANALYTICS_PAGE, dimension: DEFAULT_ADMIN_DIMENSION },
      'push',
      [],
      false,
    );
  }, [applyQuery, scope, takePendingFilters]);

  const setDimension = useCallback(
    (dimension: AnalyticsDimension) => {
      if (scope !== 'admin') return;
      if (!DIMENSION_VALUES.includes(dimension)) {
        setUrlIssues([{ param: 'dimension', value: String(dimension), code: 'INVALID_FILTER' }]);
        return;
      }
      // 与 parseAnalyticsUrl 共用同一张冲突表（服务端 DIMENSION_FILTER_CONFLICTS）：
      // 新维度决定对象分区，另一分区残留的筛选会直接 400，必须一起丢掉并告知用户。
      // 只清理「另一侧」——不反过来覆盖 setFilter 已实现的 postId→post / path→path 联动。
      const filters: AnalyticsFilters = { ...queryRef.current.filters };
      const issues: AnalyticsUrlIssue[] = [];
      for (const name of dimensionFilterConflicts(dimension, filters)) {
        issues.push({ param: name, value: String(filters[name]), code: 'DIMENSION_FILTER_CONFLICT' });
        delete filters[name];
      }
      // 选择维度本身就是「进入分析」动作：写入激活态，URL 显式带 dimension。
      applyQuery({ dimension, filters, page: DEFAULT_ANALYTICS_PAGE }, 'push', issues, true);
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

  const setCompare = useCallback(
    (enabled: boolean) => {
      // 与 setPage / setLimit 同一条 scope 守卫：公开页不提供环比开关，绝不改状态、
      // 不写 URL、不发请求（公开 URL 的 compare=0 来自 canonical 链接，由 parse 处理）。
      // 与它们不同的是这里记录 issue 而不是静默 no-op：UI 能解释「该操作仅后台生效」，
      // 且 issue 只含参数名/入参，不携带任何管理筛选值。
      if (scope !== 'admin') {
        setUrlIssues([{ param: 'compare', value: String(enabled), code: 'ADMIN_ONLY_PARAM' }]);
        return;
      }
      if (typeof enabled !== 'boolean') {
        setUrlIssues([{ param: 'compare', value: String(enabled), code: 'INVALID_FILTER' }]);
        return;
      }
      // 环比只影响「是否多算上一周期」的展示口径，与分页无关，因此不复位 page。
      // admin canonical 会显式写回 compare=1 / compare=0。
      applyQuery({ compare: enabled });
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
    drilldownActive,
    activateDrilldown,
    deactivateDrilldown,
    setRange,
    setFilter,
    clearFilters,
    setDimension,
    setPage,
    setLimit,
    setCompare,
    retryOverview,
    retryDrilldown,
    retry,
  };
}
