/**
 * 统一分析接口（`/api/analytics/overview` / `drilldown` / `export`）的前端 DTO 与常量。
 *
 * 契约以 `pb_hooks/lib/analytics_query.js` + `pb_hooks/lib/analytics_contract.js`
 * 的真实返回为准（Task 4 已在真实 PocketBase 上锁定，见
 * `scripts/test-analytics-local.mjs` 的 `[api]` 套件）：
 *
 * - 指标字段可以是 `null`：能力限制（POLICY_LIMITED / CROSS_FILTER_REQUIRES_RAW）
 *   或数据不可用。**绝不** 用 0 代理「不可用」——0 只能表示「确实没人看」。
 * - 公开 overview 的 `topDevices` 是 `null`（无权限），`[]` 才表示「没有数据」。
 * - `countries` 只含 `{ key, level }`，公开接口永不返回国家级精确计数；
 *   小样本国家（max(views, visitorDays) < 5）完全省略。
 * - `coverage.detail` 是能力代码而不是失败：`available` / `POLICY_LIMITED` /
 *   `CROSS_FILTER_REQUIRES_RAW`。
 */

export const ANALYTICS_RANGES = ['7d', '30d', '90d', '1y', 'all'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const ANALYTICS_DIMENSIONS = ['post', 'path', 'referrer', 'country', 'region', 'device'] as const;
export type AnalyticsDimension = (typeof ANALYTICS_DIMENSIONS)[number];

export const ANALYTICS_DEVICES = ['desktop', 'mobile', 'tablet', 'bot'] as const;
export type AnalyticsDevice = (typeof ANALYTICS_DEVICES)[number];

/** 与服务端 `analytics_contract.FILTER_NAMES` 顺序一致（URL 规范化的稳定顺序）。 */
export const ANALYTICS_FILTER_NAMES = ['postId', 'path', 'referrerOrigin', 'country', 'region', 'device'] as const;
export type AnalyticsFilterName = (typeof ANALYTICS_FILTER_NAMES)[number];

/**
 * 公开 overview 允许的筛选（服务端 `PUBLIC_OVERVIEW_FILTERS`）：
 * 针对「对象」的筛选不会暴露国家级精确聚合。country / region / device
 * 只在 step-up 的 drilldown 里有效，overview 传这些会 400。
 */
export const PUBLIC_OVERVIEW_FILTERS = ['postId', 'path', 'referrerOrigin'] as const;
export type PublicOverviewFilterName = (typeof PUBLIC_OVERVIEW_FILTERS)[number];

/** 仅管理员 drilldown（step-up）可用的筛选。 */
export const ADMIN_ONLY_FILTERS = ['country', 'region', 'device'] as const satisfies readonly AnalyticsFilterName[];
export type AdminOnlyFilterName = (typeof ADMIN_ONLY_FILTERS)[number];

export const DEFAULT_ANALYTICS_RANGE: AnalyticsRange = '30d';
export const DEFAULT_ANALYTICS_PAGE = 1;
export const MAX_ANALYTICS_PAGE = 10000;
export const DEFAULT_ANALYTICS_LIMIT = 20;
export const MAX_ANALYTICS_LIMIT = 100;
/** 环比默认开启；服务端缺省关闭，前端按产品口径显式开启。 */
export const DEFAULT_ANALYTICS_COMPARE = true;
/** 后台工作台默认下钻维度（对象下钻优先）。 */
export const DEFAULT_ADMIN_DIMENSION: AnalyticsDimension = 'post';
/** 与服务端 `MAX_EXPORT_ROWS` 一致：单次导出的聚合行上限。 */
export const MAX_EXPORT_ROWS = 10000;

export type AnalyticsScope = 'public' | 'admin';

export interface AnalyticsFilters {
  postId?: string;
  path?: string;
  referrerOrigin?: string;
  country?: string;
  region?: string;
  device?: string;
}

/** 请求参数。服务端会把缺省的 range 补成 30d，但显式非法值一律 400。 */
export interface AnalyticsQuery {
  range?: AnalyticsRange;
  filters?: AnalyticsFilters;
  compare?: boolean;
  dimension?: AnalyticsDimension;
  page?: number;
  limit?: number;
}

/** 已被前端校验/规范化后的查询状态（hook 对外暴露的形状）。 */
export interface AnalyticsQueryState {
  range: AnalyticsRange;
  filters: AnalyticsFilters;
  dimension?: AnalyticsDimension;
  page: number;
  limit: number;
  compare: boolean;
}

export type AnalyticsDetail = 'available' | 'POLICY_LIMITED' | 'CROSS_FILTER_REQUIRES_RAW' | string;
export type AnalyticsSourceMode = 'raw' | 'rollup' | 'mixed-daily' | string;
export type AnalyticsGeoState = 'ready' | 'empty' | 'unavailable' | 'error' | string;

export interface AnalyticsCoverage {
  mode: AnalyticsSourceMode;
  timezone: string;
  sourceMinDay: string;
  rawFromDay: string;
  rawStartDay: string;
  lastFinalizedDay: string;
  windowStartDay: string;
  windowEndDay: string;
  metricEndDay: string;
  /** 真正拿到数据的天数（缺口日不计）。 */
  coveredDays: number;
  /** 水位内缺少 rollup 行的自然日；绝不补 0。 */
  missingDays: string[];
  partial: boolean;
  detail: AnalyticsDetail;
}

export interface AnalyticsMetrics {
  pageViews: number | null;
  visitorDays: number | null;
  /** 含今天残日的窗口日均。 */
  averageDaily: number | null;
  /** 只含完整自然日，环比唯一合法口径。 */
  completeDayAverage: number | null;
  /** 有记录期日均（补充口径，不用于环比）。 */
  coveredDayAverage: number | null;
  todayPartial: number | null;
  interactions: number | null;
}

export interface AnalyticsCompare {
  available: boolean;
  baseline: number | null;
  delta: number | null;
  reason: string | null;
}

export interface AnalyticsSeriesPoint {
  /** 按日 `YYYY-MM-DD`；1y/all 按月 `YYYY-MM`。 */
  bucket: string;
  pageViews: number;
  visitorDays: number;
  complete: boolean;
}

export interface AnalyticsCountryLevel {
  key: string;
  level: 'low' | 'medium' | 'high' | '';
}

export interface AnalyticsGeoStatus {
  status: AnalyticsGeoState;
}

export interface AnalyticsAvailability {
  views: boolean;
  interactions: boolean;
  geo: boolean;
}

export interface AnalyticsPostRankingItem {
  key: string;
  title: string;
  slug: string;
  views: number;
  visitorDays: number;
}

export interface AnalyticsReferrerRankingItem {
  key: string;
  views: number;
}

export interface AnalyticsDeviceRankingItem {
  key: string;
  views: number;
  visitorDays: number;
}

export interface AnalyticsDrilldownItem {
  key: string;
  label: string;
  views: number;
  visitorDays: number;
}

export interface AnalyticsPagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface AnalyticsPreviousWindow {
  fromDay: string;
  toDay: string;
}

export interface AnalyticsMeta {
  range: AnalyticsRange | string;
  fromDay: string;
  toDay: string;
  from: string;
  toExclusive: string;
  compare: boolean;
  previous: AnalyticsPreviousWindow | null;
  timezone: string;
  generatedAt: string;
  filters: AnalyticsFilters;
  dimension: AnalyticsDimension | null;
  /** 服务端判定的访问范围：public / author / admin。 */
  scope: string;
}

export interface AnalyticsOverview {
  meta: AnalyticsMeta;
  coverage: AnalyticsCoverage;
  metrics: AnalyticsMetrics;
  compare: AnalyticsCompare;
  series: AnalyticsSeriesPoint[];
  /**
   * 上一周期逐日序列（与 `series` 同形，仅含已完整日）。
   *
   * `compare.available === false` 时服务端恒返回 `[]`；旧版响应可能没有该字段
   * （`undefined`）。UI 既不能把 `[]` 当成「接口永不返回」，也不能跨源拼一条。
   */
  previousSeries?: AnalyticsSeriesPoint[] | null;
  countries: AnalyticsCountryLevel[];
  /** 是否存在低于展示门槛的小样本国家/地区（公开视角只给布尔值，防跨窗口差分）。 */
  hasSmallCountries?: boolean;
  /** 仅管理端视角返回的精确小样本国家计数；公开视角不再下发。 */
  smallCountryCount?: number;
  geo: AnalyticsGeoStatus;
  availability: AnalyticsAvailability;
  topPosts: AnalyticsPostRankingItem[];
  topReferrers: AnalyticsReferrerRankingItem[];
  /** `null` = 无权限（公开/reader），`[]` = 无数据。 */
  topDevices: AnalyticsDeviceRankingItem[] | null;
}

/**
 * 下钻响应：与 overview 同形，额外带 `items` / `pagination`。
 *
 * 服务端 drilldown（admin/step-up）同样会返回 `topDevices`（非公开范围是数组，
 * 公开范围才是 null），因此这里**不能** Omit 掉该字段，否则 UI 拿不到设备分布。
 */
export interface AnalyticsDrilldown extends AnalyticsOverview {
  items: AnalyticsDrilldownItem[];
  pagination: AnalyticsPagination;
}

/**
 * 导出结果。
 * 跨源联调时（4321 → 8090）浏览器拿不到未暴露的响应头，
 * 因此 `rows` / `truncated` 可能是 `null`——那不是 0 / false。
 */
export interface AnalyticsCsvExport {
  filename: string;
  rows: number | null;
  truncated: boolean | null;
  size: number;
}

export type AnalyticsSectionStatus = 'idle' | 'loading' | 'ready' | 'error';

export type AnalyticsErrorCode =
  | 'INVALID_RANGE'
  | 'INVALID_FILTER'
  | 'UNAUTHORIZED'
  | 'ADMIN_STEP_UP_REQUIRED'
  | 'POLICY_LIMITED'
  | 'CROSS_FILTER_REQUIRES_RAW'
  | 'QUERY_FAILED'
  /** 429：匿名 overview 限流。UI 必须提示稍后重试，绝不自动循环重试。 */
  | 'RATE_LIMITED'
  /** 503：range=all 时 analytics_meta 不可读，不等于「没有数据」。 */
  | 'META_UNAVAILABLE'
  | 'NETWORK'
  | 'UNKNOWN';

/** 结构化错误（`AnalyticsRequestError` 实现该形状，hook 只依赖类型）。 */
export interface AnalyticsError {
  readonly name: string;
  readonly message: string;
  readonly code: AnalyticsErrorCode | string;
  readonly status: number;
  readonly detail: string;
  /**
   * 429 的可等待秒数：来自响应 `Retry-After` 头或错误体 `retryAfterSeconds`。
   * 拿不到就是 `null`（不是 0），UI 显示「稍后重试」而不是伪造倒计时。
   */
  readonly retryAfterSeconds?: number | null;
}

export interface AnalyticsErrorBody {
  code?: string;
  detail?: string;
  message?: string;
}

/** URL 中被丢弃的参数（非法白名单值 / 公开范围不应出现的参数 / 被拒绝的 setter 入参）。 */
export interface AnalyticsUrlIssue {
  param: string;
  value: string;
  /**
   * 'INVALID_RANGE' | 'INVALID_FILTER' | 'DIMENSION_FILTER_CONFLICT' |
   * 'ROLE_FILTER_IGNORED' | 'ADMIN_ONLY_PARAM' | ...
   */
  code: string;
}

// ---------------------------------------------------------------------------
// 筛选值规范化 —— 与 pb_hooks/lib/analytics_contract.js 逐条镜像
//
// 后端的失败关闭规则（postId 字符集/长度、path 的 `/` 开头且无 `..`/反斜杠/
// 非法 `%XX`、origin 只保留 scheme://host 且无 userinfo/控制字符、region 的
// country|code 形式与字符集、country 与 region 必须一致）在这里同步一份：
// 非法值在「解析 URL」阶段就会被丢弃并记录 issue，绝不发一个必然 400 的请求。
// ---------------------------------------------------------------------------

export const MAX_ANALYTICS_POST_ID = 64;
export const MAX_ANALYTICS_PATH = 200;
export const MAX_ANALYTICS_ORIGIN = 500;
export const MAX_ANALYTICS_REGION = 32;

const POST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// 与 stats_lib.js 的 PATH_ALLOWED_PATTERN / PATH_BAD_ESCAPE_PATTERN 逐字一致。
const PATH_ALLOWED_PATTERN = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/%?#\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+$/;
const PATH_BAD_ESCAPE_PATTERN = /%(?![0-9A-Fa-f]{2})/;
// 与 analytics_contract.normalizeOrigin 一致：只保留 scheme://host。
const ORIGIN_PATTERN = /^(https?):\/\/([^/?#\\\s]+)(?:[/?#]|$)/i;
const REGION_PART_PATTERN = /^[A-Za-z0-9_.\-\u4e00-\u9fff]+$/;
const COUNTRY_PATTERN = /^[A-Za-z]{2}$/;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

/** path 筛选口径：`/` 开头、≤200、无 `..`、无反斜杠、无 `//` 开头、字符合集与 `%XX` 合法。 */
export function isValidAnalyticsPath(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_ANALYTICS_PATH) return false;
  if (value.charAt(0) !== '/' || value.indexOf('//') === 0) return false;
  if (value.indexOf('..') !== -1 || value.indexOf('\\') !== -1) return false;
  if (!PATH_ALLOWED_PATTERN.test(value)) return false;
  if (PATH_BAD_ESCAPE_PATTERN.test(value)) return false;
  return true;
}

/** origin 只接受 scheme://host（丢弃 path/query/fragment），scheme 小写、host 原样。 */
export function normalizeAnalyticsOrigin(value: string): string | null {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source) return null;
  if (CONTROL_CHARS_PATTERN.test(source)) return null;
  const match = ORIGIN_PATTERN.exec(source);
  if (!match || !match[2] || match[2].indexOf('@') !== -1) return null;
  const origin = `${match[1].toLowerCase()}://${match[2]}`;
  return origin.length <= MAX_ANALYTICS_ORIGIN ? origin : null;
}

/** region 只接受汇总键 `country|region_code`（如 `CN|beijing`），country 大写。 */
export function normalizeAnalyticsRegion(value: string): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const pipe = text.indexOf('|');
  if (pipe === -1) return null;
  const country = text.slice(0, pipe);
  const region = text.slice(pipe + 1);
  if (!COUNTRY_PATTERN.test(country)) return null;
  if (region.length === 0 || region.length > MAX_ANALYTICS_REGION) return null;
  if (!REGION_PART_PATTERN.test(region)) return null;
  return `${country.toUpperCase()}|${region}`;
}

/**
 * 单个筛选值规范化；`null` 表示非法（调用方必须丢弃/失败关闭）。
 *
 * service 与 hook 共用：URL 解析出来的值、请求里发出的值、URL 回写的值三处同源，
 * 因此 meta.filters 与前端 state 天然一致。
 */
export function normalizeAnalyticsFilterValue(name: AnalyticsFilterName, value: string): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  switch (name) {
    case 'postId':
      return POST_ID_PATTERN.test(text) ? text : null;
    case 'path':
      return isValidAnalyticsPath(text) ? text : null;
    case 'referrerOrigin':
      return normalizeAnalyticsOrigin(text);
    case 'country':
      return COUNTRY_PATTERN.test(text) ? text.toUpperCase() : null;
    case 'region':
      return normalizeAnalyticsRegion(text);
    case 'device': {
      const device = text.toLowerCase();
      return (ANALYTICS_DEVICES as readonly string[]).includes(device) ? device : null;
    }
    default:
      return null;
  }
}

/** country 与 region 同时存在时必须一致（region 以 `country|` 开头）。 */
export function isCountryRegionConsistent(filters: AnalyticsFilters): boolean {
  if (filters.country === undefined || filters.region === undefined) return true;
  return filters.region.indexOf(`${filters.country}|`) === 0;
}

/**
 * 维度 / 筛选冲突表 —— 逐条镜像服务端 `analytics_query.js` 的
 * `DIMENSION_FILTER_CONFLICTS`（URL 解析与 `setDimension` 共用同一张表，
 * 两处规则不会漂移）。
 *
 * 只有对象分区（post / path）互斥：country / region / referrer / device 维度
 * 与 postId / path 是**合法交叉筛选**（「某篇文章按国家下钻」依赖它），
 * 所以「维度不是 path」并不等于要删掉 path——那会破坏交叉筛选能力。
 */
export const DIMENSION_FILTER_CONFLICTS = [
  { dimension: 'path', filter: 'postId' },
  { dimension: 'post', filter: 'path' },
] as const satisfies ReadonlyArray<{
  dimension: AnalyticsDimension;
  filter: AnalyticsFilterName;
}>;

/** 新维度下必须丢弃的筛选（服务端对组合直接 400，前端提前失败关闭）。 */
export function dimensionFilterConflicts(
  dimension: AnalyticsDimension | undefined,
  filters: AnalyticsFilters,
): AnalyticsFilterName[] {
  if (!dimension) return [];
  const conflicts: AnalyticsFilterName[] = [];
  for (const rule of DIMENSION_FILTER_CONFLICTS) {
    if (rule.dimension !== dimension) continue;
    if (filters[rule.filter] !== undefined) conflicts.push(rule.filter);
  }
  return conflicts;
}

/**
 * `compare` 的 URL 口径 —— 显式状态，不是可以静默丢掉的缺省值：
 *
 * - 解析：缺省 = `DEFAULT_ANALYTICS_COMPARE`（开启）；`1` / `true` / `on` /
 *   `previous` 视为开启；`0` / `false` / `off` 视为关闭；未知写法丢弃并记录
 *   `INVALID_FILTER`，绝不错当布尔值。
 * - 写回：admin canonical 永远显式 `compare=1` / `compare=0`（Task 9
 *   `/admin/insights?...&compare=1`），刷新/后退/scope 切换都保留；
 *   public 允许省略开启态，但关闭态必须保留 `compare=0`，否则用户主动关闭会被
 *   地址栏抹掉、UI 只能误报「暂无可比历史」。
 * - 请求：overview / drilldown 真实发送 `compare` 布尔；export 缺省关闭。
 */
export const ANALYTICS_COMPARE_ON_VALUES = ['1', 'true', 'on', 'previous'] as const;
export const ANALYTICS_COMPARE_OFF_VALUES = ['0', 'false', 'off'] as const;

export function normalizeAnalyticsCompareValue(value: string): boolean | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if ((ANALYTICS_COMPARE_ON_VALUES as readonly string[]).includes(text)) return true;
  if ((ANALYTICS_COMPARE_OFF_VALUES as readonly string[]).includes(text)) return false;
  return null;
}

/**
 * 识别「取消」而不是「网络失败」。
 *
 * PocketBase SDK 的 `ClientResponseError` 用 `isAbort` 表示取消；
 * 浏览器 `fetch` / `DOMException` 用 `name === 'AbortError'`；
 * SDK 包装后原始错误挂在 `originalError` 上。三种形状都必须当作取消。
 */
export function isAnalyticsCancellation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  if (record.isAbort === true) return true;
  if (record.name === 'AbortError') return true;
  const original = record.originalError;
  if (original && typeof original === 'object' && (original as Record<string, unknown>).name === 'AbortError') {
    return true;
  }
  return false;
}

/** 统一取消错误：`name` 固定为 AbortError，调用方只需认这一种形状。 */
export function createAnalyticsAbortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * 把共享 promise 与「本次调用」的 signal 做 race。
 *
 * 不能把 signal 传给 pb-cache 的底层 single-flight 请求：同一个 key 的匿名 GET
 * 共享一个 promise，任何一个 consumer 的 abort 都会连带拒绝其他 consumer，
 * 并且会让共享缓存 promise 变成失败。这里只拒绝本次调用，底层请求继续完成
 * （成功时照常回填缓存，供后续 consumer 复用）。
 */
export function withAnalyticsAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // 底层 promise 仍会 settle；挂一个空 handler，避免未处理的 rejection。
    promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.reject(createAnalyticsAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAnalyticsAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
