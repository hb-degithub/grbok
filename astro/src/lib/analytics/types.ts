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
  countries: AnalyticsCountryLevel[];
  smallCountryCount: number;
  geo: AnalyticsGeoStatus;
  availability: AnalyticsAvailability;
  topPosts: AnalyticsPostRankingItem[];
  topReferrers: AnalyticsReferrerRankingItem[];
  /** `null` = 无权限（公开/reader），`[]` = 无数据。 */
  topDevices: AnalyticsDeviceRankingItem[] | null;
}

export interface AnalyticsDrilldown extends Omit<AnalyticsOverview, 'topDevices'> {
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

/** URL 中被丢弃的参数（非法白名单值 / 公开范围不应出现的参数）。 */
export interface AnalyticsUrlIssue {
  param: string;
  value: string;
  /**
   * 'INVALID_RANGE' | 'INVALID_FILTER' | 'DIMENSION_FILTER_CONFLICT' |
   * 'ROLE_FILTER_IGNORED' | 'ADMIN_ONLY_PARAM' | ...
   */
  code: string;
}
