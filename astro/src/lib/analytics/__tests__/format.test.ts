import { describe, expect, it } from 'vitest';

import {
  analyticsErrorText,
  COMPARE_DISABLED_TEXT,
  compareText,
  countryLevelLabel,
  coverageText,
  detailText,
  exportSummaryText,
  filenameFromDisposition,
  formatAverage,
  formatBucketLabel,
  formatMetric,
  formatNumber,
  formatSigned,
  geoStatusText,
  isMetaUnavailableError,
  isRateLimitedError,
  metricCaption,
  metricLabel,
  rangeDays,
  rangeLabel,
  retryAfterText,
  sectionUnavailableText,
} from '../format';
import type { AnalyticsCoverage, AnalyticsError, AnalyticsMetrics } from '../types';

/**
 * 指标文案契约（设计 §6.2 / §7）：
 * - 访客·日不是「跨天独立访客」；
 * - 日均含今天残日，完整日日均才用于环比；
 * - 不可用必须显示「暂无可比历史 / —」，绝不用 0 冒充；
 * - 覆盖率不完整时只能显示「有记录期日均」而不是完整窗口日均。
 */

const coverage: AnalyticsCoverage = {
  mode: 'mixed-daily',
  timezone: 'Asia/Shanghai',
  sourceMinDay: '2026-06-30',
  rawFromDay: '2026-08-30',
  rawStartDay: '2026-08-30',
  lastFinalizedDay: '2026-11-26',
  windowStartDay: '2026-10-29',
  windowEndDay: '2026-11-27',
  metricEndDay: '2026-11-27',
  coveredDays: 29,
  missingDays: ['2026-11-17'],
  partial: true,
  detail: 'available',
};

describe('指标文案 · 真实口径', () => {
  it('访客·日必须写明不是跨天独立访客', () => {
    expect(metricCaption('visitorDays')).toContain('非跨天独立访客');
  });

  it('日均说明含今天残日，完整日日均说明用于环比', () => {
    expect(metricCaption('averageDaily')).toContain('含今天');
    expect(metricCaption('completeDayAverage')).toContain('完整');
    expect(metricLabel('averageDaily')).toContain('含今天');
  });

  it('有记录期日均只在覆盖不完整时作为补充口径', () => {
    expect(metricCaption('coveredDayAverage')).toContain('有记录日');
    expect(metricCaption('coveredDayAverage')).toContain('不用于环比');
  });

  it('浏览量不得声称是真实人类阅读', () => {
    expect(metricCaption('pageViews')).toContain('bot');
  });
});

describe('环比文案 · 不可比时不伪造数字', () => {
  it('所有不可比原因统一显示「暂无可比历史」', () => {
    for (const reason of [
      'RANGE_90D_NOT_COMPARABLE',
      'RANGE_NOT_COMPARABLE',
      'PREVIOUS_WINDOW_OUTSIDE_RAW',
      'PREVIOUS_WINDOW_NOT_COVERED',
      'CURRENT_WINDOW_INCOMPLETE',
      'RAW_HISTORY_UNAVAILABLE',
    ]) {
      expect(compareText({ available: false, baseline: null, delta: null, reason })).toBe('暂无可比历史');
    }
    expect(compareText({ available: false, baseline: null, delta: null, reason: null })).toBe('暂无可比历史');
    expect(compareText(null)).toBe('暂无可比历史');
  });

  it('可比时给出完整日基线与绝对日均差', () => {
    const text = compareText({ available: true, baseline: 5, delta: 1.25, reason: null });
    expect(text).toContain('较上一完整周期');
    expect(text).toContain('+1.3');
    expect(text).toContain('基线 5.0');
  });

  it('用户/URL 主动关闭（enabled=false）显示「环比已关闭」，不得误报「暂无可比历史」', () => {
    // 关闭环比时服务端返回 reason=null、available=false：单看 DTO 无法与「数据不足」区分，
    // 因此调用方必须把开关状态传进来，否则公开页会把用户主动关闭说成没有历史数据。
    expect(COMPARE_DISABLED_TEXT).toBe('环比已关闭');
    const unavailable = { available: false, baseline: null, delta: null, reason: null } as const;
    expect(compareText(unavailable, { enabled: false })).toBe(COMPARE_DISABLED_TEXT);
    expect(compareText(unavailable, { enabled: false })).not.toBe('暂无可比历史');
    // 其它不可比原因也不能盖过「关闭」语义。
    expect(compareText({ ...unavailable, reason: 'RANGE_90D_NOT_COMPARABLE' }, { enabled: false })).toBe(
      COMPARE_DISABLED_TEXT,
    );
    // 过期响应里若仍带 available=true，也以用户选择为准（不发 compare 的请求不会给出真环比）。
    expect(
      compareText({ available: true, baseline: 5, delta: 1.25, reason: null }, { enabled: false }),
    ).toBe(COMPARE_DISABLED_TEXT);
  });

  it('enabled=true / 未提供时保持原有不可比文案（不改变旧调用点行为）', () => {
    const unavailable = { available: false, baseline: null, delta: null, reason: null } as const;
    expect(compareText(unavailable, { enabled: true })).toBe('暂无可比历史');
    expect(compareText(unavailable)).toBe('暂无可比历史');
    expect(compareText(null, { enabled: true })).toBe('暂无可比历史');
  });
});

describe('数值格式化 · null 不是 0', () => {
  it('缺失指标显示占位符，真实 0 显示 0', () => {
    expect(formatNumber(null)).toBe('—');
    expect(formatNumber(undefined)).toBe('—');
    expect(formatNumber(0)).toBe('0');
    expect(formatNumber(1234)).toBe('1,234');
    expect(formatAverage(null)).toBe('—');
    expect(formatAverage(1.24)).toBe('1.2');
    expect(formatSigned(2.5)).toBe('+2.5');
    expect(formatSigned(-1)).toBe('-1.0');
  });

  it('formatMetric 按指标类型选择整数/小数格式', () => {
    const metrics: AnalyticsMetrics = {
      pageViews: 158,
      visitorDays: null,
      averageDaily: 5.27,
      completeDayAverage: null,
      coveredDayAverage: 5.45,
      todayPartial: 0,
      interactions: null,
    };
    expect(formatMetric('pageViews', metrics.pageViews)).toBe('158');
    expect(formatMetric('visitorDays', metrics.visitorDays)).toBe('—');
    expect(formatMetric('averageDaily', metrics.averageDaily)).toBe('5.3');
    expect(formatMetric('todayPartial', metrics.todayPartial)).toBe('0');
    expect(formatMetric('interactions', metrics.interactions)).toBe('—');
  });
});

describe('覆盖与能力文案', () => {
  it('覆盖率不完整时列出实际覆盖天数与缺失日结天数', () => {
    const text = coverageText(coverage);
    expect(text).toContain('已覆盖 29 天');
    expect(text).toContain('缺少 1 天日结数据');
    expect(text).toContain('覆盖率不完整');
  });

  it('完整覆盖不显示缺口提示', () => {
    expect(coverageText({ ...coverage, missingDays: [], partial: false })).toBe('已覆盖 29 天');
  });

  it('能力代码给出可解释文案而不是报错', () => {
    expect(detailText('POLICY_LIMITED')).toContain('不支持对象下钻');
    expect(detailText('CROSS_FILTER_REQUIRES_RAW')).toContain('早于原始事件保留期');
    expect(detailText('available')).toBe('');
  });

  it('地理未配置、无数据、失败是三种不同状态', () => {
    const messages = [geoStatusText('unavailable'), geoStatusText('empty'), geoStatusText('error')];
    expect(messages[0]).toContain('未配置');
    expect(messages[1]).toContain('无地理数据');
    expect(messages[2]).toContain('加载失败');
    expect(new Set(messages).size).toBe(3);
  });

  it('局部失败模块有独立的重试文案', () => {
    expect(sectionUnavailableText('views')).toContain('浏览');
    expect(sectionUnavailableText('interactions')).toContain('互动');
    expect(sectionUnavailableText('geo')).toContain('地理');
  });
});

describe('错误文案 · 429 限流与 503 元数据不可用', () => {
  const baseError: AnalyticsError = {
    name: 'AnalyticsRequestError',
    message: 'OVERVIEW_RATE_LIMITED',
    code: 'RATE_LIMITED',
    status: 429,
    detail: 'OVERVIEW_RATE_LIMITED',
    retryAfterSeconds: 12,
  };

  it('429 提示请求过于频繁并透传 retryAfterSeconds', () => {
    const text = analyticsErrorText(baseError);
    expect(text).toContain('请求过于频繁');
    expect(text).toContain('稍后重试');
    expect(text).toContain('12 秒');
    expect(isRateLimitedError(baseError)).toBe(true);
    expect(isMetaUnavailableError(baseError)).toBe(false);
  });

  it('429 拿不到 Retry-After 时不伪造秒数，仍提示稍后重试', () => {
    const text = retryAfterText(null);
    expect(text).toContain('请求过于频繁');
    expect(text).toContain('稍后重试');
    expect(text).not.toMatch(/[0-9]+ 秒/);
    expect(analyticsErrorText({ ...baseError, retryAfterSeconds: null })).not.toMatch(/[0-9]+ 秒/);
  });

  it('503 明确说覆盖信息不可用，而不是普通空数据', () => {
    const error: AnalyticsError = {
      name: 'AnalyticsRequestError',
      message: 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY',
      code: 'META_UNAVAILABLE',
      status: 503,
      detail: 'RANGE_ALL_REQUIRES_SOURCE_MIN_DAY',
      retryAfterSeconds: null,
    };
    const text = analyticsErrorText(error);
    expect(text).toContain('数据覆盖信息');
    expect(text).toContain('不是空数据');
    expect(isMetaUnavailableError(error)).toBe(true);
    expect(isRateLimitedError(error)).toBe(false);
  });

  it('无需文案的空错误安全返回空串', () => {
    expect(analyticsErrorText(null)).toBe('');
  });
});

describe('范围、国家等级与导出文案', () => {
  it('范围标签与天数', () => {
    expect(rangeLabel('30d')).toBe('近 30 天');
    expect(rangeLabel('1y')).toBe('近 1 年');
    expect(rangeLabel('all')).toBe('全部历史');
    expect(rangeDays('90d')).toBe(90);
    expect(rangeDays('1y')).toBeNull();
    expect(rangeDays('all')).toBeNull();
  });

  it('公开国家等级只给离散档位，不暗示精确数值', () => {
    expect(countryLevelLabel('high')).toBe('高');
    expect(countryLevelLabel('medium')).toBe('中');
    expect(countryLevelLabel('low')).toBe('低');
    expect(countryLevelLabel('')).toContain('不公开');
    expect(countryLevelLabel('whatever')).toContain('不公开');
  });

  it('导出提示区分已导出行数与截断', () => {
    expect(exportSummaryText({ rows: 4, truncated: false })).toContain('已导出 4 行');
    const truncated = exportSummaryText({ rows: 10000, truncated: true });
    expect(truncated).toContain('10000');
    expect(truncated).toContain('缩小范围');
    expect(exportSummaryText({ rows: null, truncated: null })).toBe('CSV 已生成');
  });

  it('从 Content-Disposition 解析文件名', () => {
    expect(filenameFromDisposition('attachment; filename="analytics-30d-20261127.csv"')).toBe(
      'analytics-30d-20261127.csv',
    );
    expect(
      filenameFromDisposition("attachment; filename*=UTF-8''analytics-%E4%B8%AD%E6%96%87.csv"),
    ).toBe('analytics-中文.csv');
    expect(filenameFromDisposition('')).toBe('');
  });

  it('日/月桶标签可读', () => {
    expect(formatBucketLabel('2026-11-27')).toBe('11-27');
    expect(formatBucketLabel('2026-11')).toBe('2026 年 11 月');
  });
});
