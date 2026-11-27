/**
 * 分析看板文案与数值格式化。
 *
 * 唯一职责：把 DTO 里的真实口径翻译成「不会说谎」的文案（设计 §6.2 / §7）：
 * - `null` 表示不可用/能力限制，显示占位符而不是 0；
 * - 访客·日不是跨天独立访客，日均含今天残日，完整日日均才可用于环比；
 * - 覆盖率不完整时用「有记录期日均」，不把无历史当成零访问；
 * - 公开国家只有离散档位，小样本国家不披露。
 *
 * 纯函数，无 React / 浏览器依赖，SSR 与测试可直接调用。
 */

import {
  MAX_EXPORT_ROWS,
  type AnalyticsCompare,
  type AnalyticsCoverage,
  type AnalyticsCsvExport,
  type AnalyticsDetail,
  type AnalyticsError,
  type AnalyticsGeoState,
  type AnalyticsMetrics,
  type AnalyticsRange,
} from './types';

/** 缺失/不可用占位符：绝不显示 0 代替「查不到」。 */
export const UNKNOWN_VALUE = '—';

export const METRIC_KEYS = [
  'pageViews',
  'visitorDays',
  'averageDaily',
  'completeDayAverage',
  'coveredDayAverage',
  'todayPartial',
  'interactions',
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

const AVERAGE_METRICS: ReadonlySet<MetricKey> = new Set<MetricKey>([
  'averageDaily',
  'completeDayAverage',
  'coveredDayAverage',
]);

function isUsableNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 整数千分位（如 1234 → 1,234）；null/NaN 返回占位符。 */
export function formatNumber(value: number | null | undefined): string {
  if (!isUsableNumber(value)) return UNKNOWN_VALUE;
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  return sign + Math.abs(rounded).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 小数（默认 1 位，用于日均）；null/NaN 返回占位符。 */
export function formatAverage(value: number | null | undefined, digits = 1): string {
  if (!isUsableNumber(value)) return UNKNOWN_VALUE;
  return value.toFixed(digits);
}

/** 带符号的差值（环比日均差）；null 返回占位符。 */
export function formatSigned(value: number | null | undefined, digits = 1): string {
  if (!isUsableNumber(value)) return UNKNOWN_VALUE;
  const fixed = value.toFixed(digits);
  return value > 0 ? `+${fixed}` : fixed;
}

/** 按指标类型选择格式：总量用整数，日均用 1 位小数。 */
export function formatMetric(key: MetricKey, value: number | null | undefined): string {
  return AVERAGE_METRICS.has(key) ? formatAverage(value) : formatNumber(value);
}

/** 从指标对象里安全取值并格式化（null 原样保留为占位符）。 */
export function formatMetricOf(metrics: AnalyticsMetrics, key: MetricKey): string {
  return formatMetric(key, metrics[key]);
}

export function rangeLabel(range: AnalyticsRange | string): string {
  switch (range) {
    case '7d':
      return '近 7 天';
    case '30d':
      return '近 30 天';
    case '90d':
      return '近 90 天';
    case '1y':
      return '近 1 年';
    case 'all':
      return '全部历史';
    default:
      return '未知范围';
  }
}

/** 固定自然日窗口的天数；1y / all 没有固定长度，返回 null。 */
export function rangeDays(range: AnalyticsRange | string): number | null {
  switch (range) {
    case '7d':
      return 7;
    case '30d':
      return 30;
    case '90d':
      return 90;
    default:
      return null;
  }
}

/** 指标卡标题（范围相关文案由调用方拼接窗口）。 */
export function metricLabel(key: MetricKey, range?: AnalyticsRange | string): string {
  const prefix = range ? rangeLabel(range) : '';
  switch (key) {
    case 'pageViews':
      return range ? `${prefix}浏览量` : '浏览量';
    case 'visitorDays':
      return '访客·日';
    case 'averageDaily':
      return '日均浏览（含今天）';
    case 'completeDayAverage':
      return '完整日日均浏览';
    case 'coveredDayAverage':
      return '有记录期日均浏览';
    case 'todayPartial':
      return '今日浏览（尚未日结）';
    case 'interactions':
      return '当前有效互动';
    default:
      return '指标';
  }
}

/** 指标口径说明：必须能独立解释「这个数字不是你以为的那个数字」。 */
export function metricCaption(key: MetricKey): string {
  switch (key) {
    case 'pageViews':
      return '范围内 pageview 事件数，包含已识别的 bot，不代表真实人类阅读量';
    case 'visitorDays':
      return '每日匿名标识去重后求和，非跨天独立访客；同一天内为近似去重';
    case 'averageDaily':
      return '浏览量 ÷ 窗口自然日数，含今天尚未结束的残日；不要与完整日日均混用';
    case 'completeDayAverage':
      return '排除今天的完整自然日日均，环比只使用这一口径';
    case 'coveredDayAverage':
      return '浏览量 ÷ 有记录日数，覆盖不完整时的补充口径，不用于环比';
    case 'todayPartial':
      return '今天尚未日结的残日浏览，与完整自然日不可直接比较';
    case 'interactions':
      return '窗口内当前有效的文章互动（反应 + 审核通过评论），不含评论自身反应';
    default:
      return '';
  }
}

/** 环比被用户/URL 主动关闭时的固定文案；不能与「暂无可比历史」混用。 */
export const COMPARE_DISABLED_TEXT = '环比已关闭';

export interface CompareTextOptions {
  /**
   * 环比开关状态（`useAnalytics().query.compare`）。
   *
   * `false` 表示用户或 canonical URL 主动关了环比：服务端此时返回
   * `compare.available=false, reason=null`，若复用「暂无可比历史」就会把
   * 「我关掉了这个计算」误报成「没有历史数据」。UI 必须传这个值。
   */
  enabled?: boolean;
}

/**
 * 环比文案。不可比时统一「暂无可比历史」，绝不显示 0% / +0。
 * 可比时给出完整日基线与绝对日均差（服务端 delta = completeDayAverage - baseline）。
 *
 * `enabled === false`（主动关闭）优先于服务端不可比原因：关闭是我们自己不发
 * `compare` 参数，不是数据缺失。
 */
export function compareText(
  compare: AnalyticsCompare | null | undefined,
  options: CompareTextOptions = {},
): string {
  if (options.enabled === false) return COMPARE_DISABLED_TEXT;
  if (!compare || compare.available !== true) return '暂无可比历史';
  const delta = formatSigned(compare.delta);
  const baseline = formatAverage(compare.baseline);
  return `较上一完整周期 ${delta} / 天（基线 ${baseline} / 天）`;
}

/** 覆盖率文案：实际覆盖天数 + 缺失日结 + 覆盖是否完整。 */
export function coverageText(coverage: AnalyticsCoverage | null | undefined): string {
  if (!coverage) return '覆盖率未知';
  const parts = [`已覆盖 ${formatNumber(coverage.coveredDays)} 天`];
  const missing = Array.isArray(coverage.missingDays) ? coverage.missingDays.length : 0;
  if (missing > 0) parts.push(`缺少 ${missing} 天日结数据`);
  if (coverage.partial) parts.push('覆盖率不完整');
  return parts.join('，');
}

/** 能力代码说明（不是错误：是服务端明确的能力边界）。 */
export function detailText(detail: AnalyticsDetail | null | undefined): string {
  switch (detail) {
    case 'POLICY_LIMITED':
      return '该时间范围只提供汇总与单维度排行，不支持对象下钻';
    case 'CROSS_FILTER_REQUIRES_RAW':
      return '所选筛选早于原始事件保留期，无法给出该组合的数据';
    default:
      return '';
  }
}

/** 地理三态（未配置 / 无数据 / 失败）必须可区分。 */
export function geoStatusText(status: AnalyticsGeoState | null | undefined): string {
  switch (status) {
    case 'ready':
      return '地理数据已就绪';
    case 'empty':
      return '当前范围无地理数据';
    case 'unavailable':
      return '地理数据未配置';
    case 'error':
      return '地理数据加载失败，可重试';
    default:
      return '地理数据状态未知';
  }
}

/** 公开国家热度档位；空/未知档位表示样本不足，不公开。 */
export function countryLevelLabel(level: string | null | undefined): string {
  switch (level) {
    case 'high':
      return '高';
    case 'medium':
      return '中';
    case 'low':
      return '低';
    default:
      return '样本不足，不公开';
  }
}

/** 局部失败模块的提示文案（模块级降级，不整页空白）。 */
export function sectionUnavailableText(section: 'views' | 'interactions' | 'geo'): string {
  switch (section) {
    case 'views':
      return '浏览数据暂不可用，可重试';
    case 'interactions':
      return '互动数据暂不可用，可重试';
    case 'geo':
      return '地理数据暂不可用，可重试';
    default:
      return '数据暂不可用，可重试';
  }
}

/**
 * 429 限流文案：有 `retryAfterSeconds` 就透传具体秒数，拿不到也不伪造倒计时。
 * 调用方不得据此自动循环重试——只提示用户稍后手动重试。
 */
export function retryAfterText(seconds: number | null | undefined): string {
  if (!isUsableNumber(seconds) || seconds <= 0) return '请求过于频繁，请稍后重试';
  return `请求过于频繁，请稍后重试（约 ${Math.ceil(seconds)} 秒后）`;
}

/** 429：匿名 overview 限流，不是数据为空/查询失败。 */
export function isRateLimitedError(error: AnalyticsError | null | undefined): boolean {
  return error?.code === 'RATE_LIMITED';
}

/** 503：覆盖元数据不可读；必须与「确实没有数据」区分开。 */
export function isMetaUnavailableError(error: AnalyticsError | null | undefined): boolean {
  return error?.code === 'META_UNAVAILABLE';
}

/**
 * 分析错误文案。
 *
 * 429 与 503 是两种「不是空数据」的独立状态：
 * - RATE_LIMITED 展示限流提示并透传 retryAfterSeconds；
 * - META_UNAVAILABLE 明确说覆盖信息不可用，避免 UI 误显示「暂无数据」。
 */
export function analyticsErrorText(error: AnalyticsError | null | undefined): string {
  if (!error) return '';
  switch (error.code) {
    case 'RATE_LIMITED':
      return retryAfterText(error.retryAfterSeconds);
    case 'META_UNAVAILABLE':
      return '数据覆盖信息暂不可用（这不是空数据），请稍后重试';
    case 'ADMIN_STEP_UP_REQUIRED':
      return '管理验证已过期，请重新验证后再试';
    case 'UNAUTHORIZED':
      return '登录状态已失效，请重新登录';
    case 'INVALID_RANGE':
    case 'INVALID_FILTER':
      return '查询条件无效，请调整筛选后重试';
    case 'NETWORK':
      return '网络连接失败，请检查网络后重试';
    case 'QUERY_FAILED':
      return '查询失败，请稍后重试';
    default:
      return '分析数据暂不可用，请稍后重试';
  }
}

/** 导出结果摘要；跨源读不到响应头时是「已生成」而不是「0 行」。 */
export function exportSummaryText(result: Pick<AnalyticsCsvExport, 'rows' | 'truncated'>): string {
  if (result.truncated === true) {
    // 上限值保持服务端口径（不带千分位），便于与 X-Exported-Rows 对照。
    return `已达到 ${MAX_EXPORT_ROWS} 行上限，请缩小范围或增加筛选后重试`;
  }
  if (result.rows === null || result.rows === undefined) return 'CSV 已生成';
  return `已导出 ${formatNumber(result.rows)} 行聚合数据`;
}

/** 从 Content-Disposition 读取文件名（RFC 5987 `filename*` 优先）。 */
export function filenameFromDisposition(header: string | null | undefined): string {
  if (!header) return '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      return encoded[1].trim();
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ? plain[1].trim() : '';
}

/** 日桶（YYYY-MM-DD → MM-DD）与月桶（YYYY-MM → YYYY 年 MM 月）标签。 */
export function formatBucketLabel(bucket: string | null | undefined): string {
  if (!bucket) return UNKNOWN_VALUE;
  if (/^\d{4}-\d{2}-\d{2}$/.test(bucket)) return bucket.slice(5);
  const month = /^(\d{4})-(\d{2})$/.exec(bucket);
  if (month) return `${month[1]} 年 ${month[2]} 月`;
  return bucket;
}
