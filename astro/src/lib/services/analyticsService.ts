/**
 * 统一分析接口的前端服务（Task 5）。
 *
 * 后端契约：`pb_hooks/lib/analytics_query.js`（真实 PocketBase 已在
 * `scripts/test-analytics-local.mjs` 的 `[api]` 套件锁定）。
 *
 * 三层职责：
 * - `normalizeAnalyticsQuery`：白名单 + 失败关闭。非法 range / 未知筛选键 /
 *   冲突筛选一律抛错，**绝不** 静默回落到一个「看起来合法」的请求。
 * - `analyticsService.overview/drilldown`：走 `getPocketBase().send`，由
 *   pocketbase.ts 的 beforeSend 自动带 `_ts` 与 step-up 管理头；保留服务端错误码。
 * - `analyticsService.exportCsv`：raw `fetch` 不走 beforeSend，因此显式补齐
 *   Authorization / X-Admin-Session / X-Browser-Fingerprint / X-Auth-Client-Time /
 *   X-Requested-With / 可选 X-Admin-Step-Up / `_ts`，并读取
 *   X-Exported-Rows、X-Truncated、Content-Disposition（跨源缺失时是 null）。
 *
 * DTO 的 null 一律原样返回：`null` 表示能力限制或不可用，0 只表示真实的 0。
 */

import type PocketBase from 'pocketbase';

import { getPocketBase } from '../pocketbase';
import { getAdminClientSession, readAdminStepUp } from '../admin-step-up';
import { getBrowserFingerprint } from '../security';
import {
  ANALYTICS_DIMENSIONS,
  ANALYTICS_FILTER_NAMES,
  ANALYTICS_RANGES,
  DEFAULT_ANALYTICS_COMPARE,
  DEFAULT_ANALYTICS_LIMIT,
  DEFAULT_ANALYTICS_PAGE,
  DEFAULT_ANALYTICS_RANGE,
  MAX_ANALYTICS_LIMIT,
  MAX_ANALYTICS_PAGE,
  createAnalyticsAbortError,
  isAnalyticsCancellation,
  isCountryRegionConsistent,
  normalizeAnalyticsFilterValue,
  withAnalyticsAbort,
  type AnalyticsCsvExport,
  type AnalyticsDimension,
  type AnalyticsDrilldown,
  type AnalyticsErrorCode,
  type AnalyticsFilterName,
  type AnalyticsFilters,
  type AnalyticsOverview,
  type AnalyticsQuery,
  type AnalyticsRange,
} from '../analytics/types';

export const ANALYTICS_ENDPOINTS = {
  overview: '/api/analytics/overview',
  drilldown: '/api/analytics/drilldown',
  export: '/api/analytics/export',
} as const;

export type AnalyticsEndpoint = keyof typeof ANALYTICS_ENDPOINTS;

const RANGE_VALUES: readonly string[] = ANALYTICS_RANGES;
const DIMENSION_VALUES: readonly string[] = ANALYTICS_DIMENSIONS;
const FILTER_VALUES: readonly string[] = ANALYTICS_FILTER_NAMES;

export interface AnalyticsRequestErrorOptions {
  code?: AnalyticsErrorCode | string;
  status?: number;
  detail?: string;
  body?: unknown;
  retryAfterSeconds?: number | null;
}

/**
 * 分析请求错误。
 *
 * 同时兼容 PocketBase SDK 的错误形状（`status` + `response.data.code`），
 * 因此 `isStepUpRequired` / `notifyStepUpExpired` 可以直接消费：
 * 403 + `ADMIN_STEP_UP_REQUIRED` 会触发内联 TOTP 重验。
 */
export class AnalyticsRequestError extends Error {
  readonly code: AnalyticsErrorCode | string;
  readonly status: number;
  readonly detail: string;
  /** 429 的可等待秒数；`null` = 服务端没给 / 响应头不可读，不是 0。 */
  readonly retryAfterSeconds: number | null;
  /** PocketBase SDK 把整个响应体放在 response；这里保留同形状供现有翻译器读取。 */
  readonly response: { code: string; detail: string; message: string; data: { code: string; detail: string } };
  readonly data: { code: string; detail: string };
  readonly body?: unknown;

  constructor(message: string, options: AnalyticsRequestErrorOptions = {}) {
    super(message);
    this.name = 'AnalyticsRequestError';
    this.code = options.code ?? 'UNKNOWN';
    this.status = options.status ?? 0;
    this.detail = options.detail ?? '';
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    const data = { code: this.code, detail: this.detail };
    this.data = data;
    this.response = { code: this.code, detail: this.detail, message, data };
    this.body = options.body;
  }
}

function invalid(code: AnalyticsErrorCode | string, detail: string): never {
  throw new AnalyticsRequestError(detail, { code, detail });
}

function invalidFilter(detail: string): never {
  invalid('INVALID_FILTER', detail);
}

function readString(source: unknown, key: string): string {
  if (!source || typeof source !== 'object') return '';
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function readNumber(source: unknown, key: string): number | null {
  if (!source || typeof source !== 'object') return null;
  const value = (source as Record<string, unknown>)[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.ceil(value);
}

/**
 * 解析 `Retry-After`：既支持秒数，也支持 HTTP-date。
 * 解析不了就返回 `null`（不伪造倒计时）。导出为纯函数便于直接测试。
 */
export function parseRetryAfterSeconds(header: string | null | undefined): number | null {
  if (!header) return null;
  const text = header.trim();
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const timestamp = Date.parse(text);
  if (Number.isNaN(timestamp)) return null;
  return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
}

interface ExtractedError {
  status: number;
  code: string;
  detail: string;
  message: string;
  retryAfterSeconds: number | null;
  body: unknown;
}

function extractError(err: unknown): ExtractedError {
  const record = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const response = record.response;
  const data = record.data;
  const nested = response && typeof response === 'object'
    ? (response as Record<string, unknown>).data
    : undefined;
  const status = typeof record.status === 'number' ? record.status : 0;
  const code = readString(record, 'code')
    || readString(response, 'code')
    || readString(data, 'code')
    || readString(nested, 'code');
  const detail = readString(record, 'detail')
    || readString(response, 'detail')
    || readString(data, 'detail')
    || readString(nested, 'detail');
  const retryAfterSeconds = readNumber(record, 'retryAfterSeconds')
    ?? readNumber(response, 'retryAfterSeconds')
    ?? readNumber(data, 'retryAfterSeconds')
    ?? readNumber(nested, 'retryAfterSeconds')
    ?? readNumber(record, 'retryAfter')
    ?? readNumber(response, 'retryAfter')
    ?? readNumber(data, 'retryAfter')
    ?? readNumber(nested, 'retryAfter');
  return {
    status,
    code,
    detail,
    message: readString(record, 'message'),
    retryAfterSeconds,
    body: response ?? data ?? null,
  };
}

function codeForStatus(status: number): AnalyticsErrorCode {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'ADMIN_STEP_UP_REQUIRED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 503) return 'META_UNAVAILABLE';
  if (status === 0) return 'NETWORK';
  return 'QUERY_FAILED';
}

/** 把 PocketBase / fetch 抛出的任意错误收敛成带服务端 code 的统一样式。 */
export function toAnalyticsRequestError(err: unknown): AnalyticsRequestError {
  if (err instanceof AnalyticsRequestError) return err;
  const extracted = extractError(err);
  const code = extracted.code || codeForStatus(extracted.status);
  const detail = extracted.detail || extracted.message;
  const message = extracted.message || detail || `分析请求失败（${code}）`;
  return new AnalyticsRequestError(message, {
    code,
    status: extracted.status,
    detail,
    body: extracted.body,
    retryAfterSeconds: extracted.retryAfterSeconds,
  });
}

/** 把 SDK 隐藏的 `Retry-After` 头补回错误对象；已有秒数时以错误体为准。 */
function withRetryAfter(error: AnalyticsRequestError, seconds: number | null): AnalyticsRequestError {
  if (seconds === null || error.retryAfterSeconds !== null) return error;
  return new AnalyticsRequestError(error.message, {
    code: error.code,
    status: error.status,
    detail: error.detail,
    body: error.body,
    retryAfterSeconds: seconds,
  });
}

/**
 * 自定义 fetch：PocketBase SDK 在抛错时会丢掉响应头，429 的 `Retry-After`
 * 只能在这里读取。匿名 overview 限流正是 429，所以这条链路必须有。
 */
function createRetryAfterFetch(onRetryAfter: (seconds: number | null) => void) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await fetch(input, init);
    onRetryAfter(parseRetryAfterSeconds(response.headers?.get?.('retry-after') ?? null));
    return response;
  };
}

function readRange(value: unknown): AnalyticsRange {
  if (value === undefined) return DEFAULT_ANALYTICS_RANGE;
  if (typeof value !== 'string' || !RANGE_VALUES.includes(value)) {
    invalid('INVALID_RANGE', 'INVALID_RANGE');
  }
  return value as AnalyticsRange;
}

function readDimension(value: unknown): AnalyticsDimension | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !DIMENSION_VALUES.includes(value)) {
    invalid('INVALID_FILTER', 'INVALID_FILTER');
  }
  return value as AnalyticsDimension;
}

function readInteger(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid('INVALID_FILTER', 'INVALID_FILTER');
  }
  return value;
}

/**
 * 逐项白名单 + 规范化；未知键/类型错误/非法值全部失败关闭（与服务端一致）。
 *
 * 校验规则与 hook 的 URL 解析共用 `normalizeAnalyticsFilterValue`：同一套口径
 * 保证发出的请求不会因为「前端以为合法、后端 400」而变成错误态。
 */
export function normalizeAnalyticsFilters(filters: AnalyticsFilters | undefined): AnalyticsFilters {
  if (filters === undefined || filters === null) return {};
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    invalidFilter('FILTERS_NOT_OBJECT');
  }
  const normalized: AnalyticsFilters = {};
  for (const key of Object.keys(filters)) {
    if (!FILTER_VALUES.includes(key)) invalidFilter('UNKNOWN_FILTER');
    const raw = (filters as Record<string, unknown>)[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') invalidFilter('FILTER_NOT_STRING');
    const value = raw.trim();
    if (!value) continue;
    const canonical = normalizeAnalyticsFilterValue(key as AnalyticsFilterName, value);
    if (canonical === null) invalidFilter(`INVALID_${key.toUpperCase()}`);
    normalized[key as AnalyticsFilterName] = canonical;
  }

  if (normalized.postId !== undefined && normalized.path !== undefined) {
    invalidFilter('POST_PATH_CONFLICT');
  }
  // country 与 region 同时出现时必须一致：region 汇总键是 country|region_code，
  // 前缀冲突的行永远查不到，属于客户端参数错误（服务端 400），前端同样失败关闭。
  if (!isCountryRegionConsistent(normalized)) {
    invalidFilter('COUNTRY_REGION_MISMATCH');
  }

  // 稳定顺序：URL / 缓存键 / 测试断言都依赖固定顺序。
  const ordered: AnalyticsFilters = {};
  for (const name of ANALYTICS_FILTER_NAMES) {
    const value = normalized[name];
    if (value !== undefined && value !== '') ordered[name] = value;
  }
  return ordered;
}

export interface NormalizedAnalyticsQuery {
  range: AnalyticsRange;
  filters: AnalyticsFilters;
  compare: boolean;
  dimension?: AnalyticsDimension;
  page: number;
  limit: number;
}

/**
 * 校验并规范化查询。
 * `overview` 不接受 dimension（服务端 400 DIMENSION_REQUIRES_DRILLDOWN）；
 * `drilldown` / `export` 必须显式给 dimension（服务端 400 DIMENSION_REQUIRED）。
 */
export function normalizeAnalyticsQuery(
  query: AnalyticsQuery = {},
  endpoint: AnalyticsEndpoint = 'overview',
): NormalizedAnalyticsQuery {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    invalid('INVALID_FILTER', 'QUERY_NOT_OBJECT');
  }
  const range = readRange(query.range);
  const filters = normalizeAnalyticsFilters(query.filters);

  if (query.compare !== undefined && typeof query.compare !== 'boolean') {
    invalidFilter('INVALID_COMPARE');
  }
  // 环比是「展示上一周期」的额外计算：overview/drilldown 默认开启（产品口径），
  // 导出默认关闭——导出只要当前窗口的聚合行，不为上一周期多算一遍
  // （服务端 parseCompare 缺省同样是 false）。
  const compare = query.compare ?? (endpoint === 'export' ? false : DEFAULT_ANALYTICS_COMPARE);

  const dimension = readDimension(query.dimension);
  if (endpoint === 'overview' && dimension !== undefined) {
    invalid('INVALID_FILTER', 'DIMENSION_REQUIRES_DRILLDOWN');
  }
  if (endpoint !== 'overview' && dimension === undefined) {
    invalid('INVALID_FILTER', 'DIMENSION_REQUIRED');
  }
  // 与服务端 `dimensionFilterConflict` 完全一致：post / path 是两个互斥分区，
  // 交叉组合在服务端必然 400，前端提前失败关闭（导出同样受益）。
  if (dimension === 'post' && filters.path !== undefined) {
    invalid('INVALID_FILTER', 'DIMENSION_FILTER_CONFLICT');
  }
  if (dimension === 'path' && filters.postId !== undefined) {
    invalid('INVALID_FILTER', 'DIMENSION_FILTER_CONFLICT');
  }

  const page = readInteger(query.page, DEFAULT_ANALYTICS_PAGE);
  if (page < 1 || page > MAX_ANALYTICS_PAGE) invalid('INVALID_FILTER', 'INVALID_PAGE');

  const requestedLimit = readInteger(query.limit, DEFAULT_ANALYTICS_LIMIT);
  if (requestedLimit < 1) invalid('INVALID_FILTER', 'INVALID_LIMIT');
  // 服务端把超过上限的 limit 截断到 100（不报错），前端保持同一口径。
  const limit = Math.min(requestedLimit, MAX_ANALYTICS_LIMIT);

  return { range, filters, compare, dimension, page, limit };
}

/**
 * 构造查询串。值一律经 URLSearchParams 编码（空格 → `+`），
 * 绝不做手工字符串拼接，避免筛选值注入。
 */
export function analyticsQueryParams(
  query: AnalyticsQuery = {},
  endpoint: AnalyticsEndpoint = 'overview',
): URLSearchParams {
  const normalized = normalizeAnalyticsQuery(query, endpoint);
  const params = new URLSearchParams();
  params.set('range', normalized.range);
  // 服务端 parseCompare 接受 `previous`（设计文案）；关闭时不发参数。
  if (normalized.compare) params.set('compare', 'previous');
  for (const name of ANALYTICS_FILTER_NAMES) {
    const value = normalized.filters[name];
    if (value !== undefined && value !== '') params.set(name, value);
  }
  if (endpoint !== 'overview') {
    params.set('dimension', String(normalized.dimension));
    params.set('page', String(normalized.page));
    params.set('limit', String(normalized.limit));
  }
  return params;
}

export interface AnalyticsRequestOptions {
  signal?: AbortSignal;
}

/**
 * 分析 GET 请求（overview / drilldown）。
 *
 * **不把调用方的 signal 传给 `pocketbase.send`**：pb-cache 对匿名 GET 做
 * single-flight（同一 key 的并发调用共享一个底层 promise）。若把 signal 透传，
 * 任何一个 consumer 取消都会连带拒绝其他 consumer，并把共享缓存写成失败。
 * 这里改为在 service 层与「本次调用」race：取消只拒绝本次调用，底层请求
 * 继续完成并照常回填缓存。
 */
function callAnalyticsApi<T>(
  path: string,
  signal: AbortSignal | undefined,
  onRetryAfter: (seconds: number | null) => void,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAnalyticsAbortError());
  const pb = getPocketBase();
  const shared = pb.send<T>(path, {
    method: 'GET',
    fetch: createRetryAfterFetch(onRetryAfter),
  });
  return withAnalyticsAbort(shared, signal);
}

/**
 * 统一把失败收敛成 `AnalyticsRequestError`；真实取消（含 PB 的 isAbort /
 * originalError AbortError）一律转成标准 AbortError，绝不落成 NETWORK 错误态。
 */
function toServiceError(err: unknown, retryAfterSeconds: number | null = null): never {
  if (isAnalyticsCancellation(err)) throw createAnalyticsAbortError();
  throw withRetryAfter(toAnalyticsRequestError(err), retryAfterSeconds);
}

function pathWithQuery(endpoint: AnalyticsEndpoint, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${ANALYTICS_ENDPOINTS[endpoint]}?${query}` : ANALYTICS_ENDPOINTS[endpoint];
}

function readExportedRows(header: string | null): number | null {
  if (header === null || header === '') return null;
  const value = Number(header);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function readTruncated(header: string | null): boolean | null {
  if (header === 'true') return true;
  if (header === 'false') return false;
  return null;
}

function readFilename(header: string | null, range: AnalyticsRange): string {
  if (!header) return `analytics-${range}.csv`;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      return encoded[1].trim();
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || `analytics-${range}.csv`;
}

function safeJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 导出下载：Object URL 用完即撤，避免 Blob 常驻内存。 */
function triggerDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    // 立即 revoke 会让部分浏览器中断下载；下一轮事件循环再释放。
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * 导出请求头。
 *
 * raw `fetch` 绕开了 pocketbase.ts 的 beforeSend，因此这里必须手工补齐：
 * Authorization（PB token，裸值不带 Bearer）、X-Admin-Session、
 * X-Browser-Fingerprint、X-Auth-Client-Time、X-Requested-With，
 * 以及可选的 X-Admin-Step-Up。缺 session/指纹时服务端才能回可恢复的
 * 403 ADMIN_STEP_UP_REQUIRED（而不是当成匿名 401）。
 */
async function buildExportHeaders(pb: PocketBase): Promise<Record<string, string>> {
  const headers: Record<string, string> = { Accept: 'text/csv, application/json' };
  const token = pb.authStore?.token;
  if (token) headers.Authorization = token;
  if (typeof window === 'undefined') return headers;

  headers['X-Admin-Session'] = getAdminClientSession();
  headers['X-Browser-Fingerprint'] = await getBrowserFingerprint();
  headers['X-Auth-Client-Time'] = new Date().toISOString();
  headers['X-Requested-With'] = 'XMLHttpRequest';
  const stepUp = readAdminStepUp();
  if (stepUp) headers['X-Admin-Step-Up'] = stepUp.credential;
  return headers;
}

async function toExportError(response: Response): Promise<AnalyticsRequestError> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // 读不到错误体（网络中断/已消费）时按状态码兜底，不吞掉真实错误码。
  }
  const body = safeJsonObject(text);
  const code = readString(body, 'code') || codeForStatus(response.status);
  const detail = readString(body, 'detail') || readString(body, 'message');
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'))
    ?? readNumber(body, 'retryAfterSeconds')
    ?? readNumber(body, 'retryAfter');
  return new AnalyticsRequestError(detail || `导出失败（HTTP ${response.status}）`, {
    code,
    status: response.status,
    detail,
    body,
    retryAfterSeconds,
  });
}

class AnalyticsService {
  /** 公开 / 后台共用总览。dimension 不允许出现（服务端 400）。 */
  async overview(
    query: AnalyticsQuery = {},
    options: AnalyticsRequestOptions = {},
  ): Promise<AnalyticsOverview> {
    const params = analyticsQueryParams(query, 'overview');
    let retryAfterSeconds: number | null = null;
    try {
      return await callAnalyticsApi<AnalyticsOverview>(
        pathWithQuery('overview', params),
        options.signal,
        (seconds) => {
          retryAfterSeconds = seconds;
        },
      );
    } catch (err) {
      toServiceError(err, retryAfterSeconds);
    }
  }

  /** 对象下钻：admin / super_admin 且 step-up 校验通过。 */
  async drilldown(
    query: AnalyticsQuery = {},
    options: AnalyticsRequestOptions = {},
  ): Promise<AnalyticsDrilldown> {
    const params = analyticsQueryParams(query, 'drilldown');
    let retryAfterSeconds: number | null = null;
    try {
      return await callAnalyticsApi<AnalyticsDrilldown>(
        pathWithQuery('drilldown', params),
        options.signal,
        (seconds) => {
          retryAfterSeconds = seconds;
        },
      );
    } catch (err) {
      toServiceError(err, retryAfterSeconds);
    }
  }

  /**
   * 有界 CSV 导出（≤10000 聚合行）。
   *
   * 返回真实行数/截断标记并触发下载；跨源拿不到响应头时是 null，
   * 调用方必须显示「CSV 已生成」而不是伪造 0 行。
   */
  async exportCsv(
    query: AnalyticsQuery = {},
    options: AnalyticsRequestOptions = {},
  ): Promise<AnalyticsCsvExport> {
    const normalized = normalizeAnalyticsQuery(query, 'export');
    const params = analyticsQueryParams(query, 'export');
    // 与 beforeSend 一致：GET 追加一次性参数，绕开边缘缓存。
    params.set('_ts', Date.now().toString(36) + Math.random().toString(36).slice(2, 8));

    const pb = getPocketBase();
    const url = `${pb.baseUrl}${pathWithQuery('export', params)}`;
    const headers = await buildExportHeaders(pb);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: options.signal,
      });
    } catch (err) {
      toServiceError(err);
    }

    if (!response.ok) throw await toExportError(response);

    const blob = await response.blob();
    const filename = readFilename(response.headers.get('content-disposition'), normalized.range);
    const rows = readExportedRows(response.headers.get('x-exported-rows'));
    const truncated = readTruncated(response.headers.get('x-truncated'));

    triggerDownload(blob, filename);
    return { filename, rows, truncated, size: blob.size };
  }
}

export const analyticsService = new AnalyticsService();
