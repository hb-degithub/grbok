'use strict';

// 分析接口的纯契约层：范围/维度/设备白名单、筛选规范化、指标计算与
// 公开小样本抑制。不访问数据库、不读 PocketBase 运行时全局，Node 测试
// 与 PB JSVM 共用同一实现。
//
// 失败一律关闭（fail closed）：未知 range 返回 INVALID_RANGE；未知/危险
// 筛选键、冲突的 postId+path、非白名单 dimension 返回 INVALID_FILTER，
// 不做静默丢弃或回落。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法，循环统一用 for。

var time = require('./analytics_time.js');

var RANGES = ['7d', '30d', '90d', '1y', 'all'];
var DIMENSIONS = ['post', 'path', 'referrer', 'country', 'region', 'device'];
var DEVICES = ['desktop', 'mobile', 'tablet', 'bot'];

// AnalyticsFilters 的键白名单（顺序即 activeFilterCount 的统计顺序）。
var FILTER_NAMES = ['postId', 'path', 'referrerOrigin', 'country', 'region', 'device'];

// AnalyticsQuery 顶层键白名单。
var QUERY_KEYS = ['range', 'compare', 'dimension', 'page', 'limit', 'filters'];

var SMALL_COHORT_MIN = 5;
var DEFAULT_RANGE = '30d';
var DEFAULT_PAGE = 1;
var MAX_PAGE = 10000;
var DEFAULT_LIMIT = 20;
var MAX_LIMIT = 100;

var MAX_POST_ID = 64;
var MAX_PATH = 200;
var MAX_ORIGIN = 500;
var MAX_REGION = 64;

function has(list, value) {
  return list.indexOf(value) !== -1;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(kind) {
  return { error: kind };
}

function isUsableCount(value) {
  return typeof value === 'number' && isFinite(value) && value >= 0;
}

// '0'..'9' 纯数字字符串或整数 number；其余（含负数、小数、空白）返回 null。
function parseIntStrict(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number') return isFinite(value) && Math.floor(value) === value ? value : null;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  return Number(value);
}

function parseCompare(value) {
  if (value === undefined || value === null || value === '' || value === false || value === 0) {
    return false;
  }
  if (value === true || value === 1) return true;
  var text = String(value).toLowerCase();
  return text === '1' || text === 'true' || text === 'previous';
}

function isValidPath(value) {
  if (value.length === 0 || value.length > MAX_PATH) return false;
  if (value.charAt(0) !== '/' || value.indexOf('//') === 0) return false;
  if (value.indexOf('..') !== -1 || value.indexOf('\\') !== -1) return false;
  for (var i = 0; i < value.length; i++) {
    var code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
    var ch = value.charAt(i);
    if (ch === ' ' || ch === '\t') return false;
    if (ch === '<' || ch === '>' || ch === '"' || ch === '\''
      || ch === '`' || ch === '{' || ch === '}' || ch === '|' || ch === '^') {
      return false;
    }
  }
  return true;
}

// 只接受 origin（无 path/query/fragment/userinfo），统一小写并去掉尾部 /。
function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  var text = value.trim();
  if (!text || text.length > MAX_ORIGIN) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  while (text.length > 1 && text.charAt(text.length - 1) === '/') text = text.slice(0, text.length - 1);
  if (!/^https?:\/\/[^\/?#@\s]+$/i.test(text)) return null;
  return text.toLowerCase();
}

function normalizeRegion(value) {
  if (typeof value !== 'string') return null;
  var text = value.trim();
  if (!text || text.length > MAX_REGION) return null;
  var pipe = text.indexOf('|');
  if (pipe !== -1) {
    var country = text.slice(0, pipe);
    var region = text.slice(pipe + 1);
    if (!/^[A-Za-z]{2}$/.test(country)) return null;
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]{1,64}$/.test(region)) return null;
    return country.toUpperCase() + '|' + region;
  }
  if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]{1,64}$/.test(text)) return null;
  return text;
}

// 读取筛选值：优先顶层键（URL 平铺写法），其次 filters 对象。
function readFilterValue(source, name) {
  if (source[name] !== undefined && source[name] !== null) return source[name];
  if (isPlainObject(source.filters)) {
    var nested = source.filters[name];
    if (nested !== undefined && nested !== null) return nested;
  }
  return undefined;
}

function normalizeFilters(source) {
  var filters = {};

  var postId = readFilterValue(source, 'postId');
  if (postId !== undefined) {
    if (typeof postId !== 'string') return invalid('INVALID_FILTER');
    var postIdText = postId.trim();
    if (postIdText) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(postIdText)) return invalid('INVALID_FILTER');
      filters.postId = postIdText;
    }
  }

  var path = readFilterValue(source, 'path');
  if (path !== undefined) {
    if (typeof path !== 'string') return invalid('INVALID_FILTER');
    var pathText = path.trim();
    if (pathText) {
      if (!isValidPath(pathText)) return invalid('INVALID_FILTER');
      filters.path = pathText;
    }
  }

  if (filters.postId !== undefined && filters.path !== undefined) {
    return invalid('INVALID_FILTER');
  }

  var origin = readFilterValue(source, 'referrerOrigin');
  if (origin !== undefined) {
    var originText = normalizeOrigin(origin);
    if (originText === null) return invalid('INVALID_FILTER');
    if (originText) filters.referrerOrigin = originText;
  }

  var country = readFilterValue(source, 'country');
  if (country !== undefined) {
    if (typeof country !== 'string' || !/^[A-Za-z]{2}$/.test(country.trim())) {
      return invalid('INVALID_FILTER');
    }
    filters.country = country.trim().toUpperCase();
  }

  var region = readFilterValue(source, 'region');
  if (region !== undefined) {
    var regionText = normalizeRegion(region);
    if (regionText === null) return invalid('INVALID_FILTER');
    if (regionText) filters.region = regionText;
  }

  var device = readFilterValue(source, 'device');
  if (device !== undefined) {
    if (typeof device !== 'string') return invalid('INVALID_FILTER');
    var deviceText = device.trim().toLowerCase();
    if (deviceText) {
      if (!has(DEVICES, deviceText)) return invalid('INVALID_FILTER');
      filters.device = deviceText;
    }
  }

  return { filters: filters };
}

function normalizeQuery(input) {
  var source = isPlainObject(input) ? input : {};

  if (source.filters !== undefined && source.filters !== null && !isPlainObject(source.filters)) {
    return invalid('INVALID_FILTER');
  }

  var rawRange = source.range;
  var range = rawRange === undefined || rawRange === null || rawRange === ''
    ? DEFAULT_RANGE
    : String(rawRange);
  if (!has(RANGES, range)) return invalid('INVALID_RANGE');

  // 顶层未知键（例如 visitor_hash / ip）不静默忽略。
  var topKeys = Object.keys(source);
  for (var i = 0; i < topKeys.length; i++) {
    if (!has(QUERY_KEYS, topKeys[i]) && !has(FILTER_NAMES, topKeys[i])) {
      return invalid('INVALID_FILTER');
    }
  }
  if (isPlainObject(source.filters)) {
    var nestedKeys = Object.keys(source.filters);
    for (var j = 0; j < nestedKeys.length; j++) {
      if (!has(FILTER_NAMES, nestedKeys[j])) return invalid('INVALID_FILTER');
    }
  }

  var dimension;
  if (source.dimension !== undefined && source.dimension !== null && source.dimension !== '') {
    dimension = String(source.dimension);
    if (!has(DIMENSIONS, dimension)) return invalid('INVALID_FILTER');
  }

  var page = parseIntStrict(source.page, DEFAULT_PAGE);
  if (page === null || page < 1 || page > MAX_PAGE) return invalid('INVALID_FILTER');
  var limit = parseIntStrict(source.limit, DEFAULT_LIMIT);
  if (limit === null || limit < 1) return invalid('INVALID_FILTER');
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  var normalizedFilters = normalizeFilters(source);
  if (normalizedFilters.error) return normalizedFilters;

  var query = {
    range: range,
    filters: normalizedFilters.filters,
    compare: parseCompare(source.compare),
    page: page,
    limit: limit,
  };
  if (dimension !== undefined) query.dimension = dimension;
  return query;
}

function activeFilterCount(filters) {
  if (!isPlainObject(filters)) return 0;
  var count = 0;
  for (var i = 0; i < FILTER_NAMES.length; i++) {
    var value = filters[FILTER_NAMES[i]];
    if (value !== undefined && value !== null && value !== '') count++;
  }
  return count;
}

// 上周期为紧邻当前窗口起点的等长完整自然日区间。
// 只有该区间整体落在 raw 保留边界（rawFromDay，含）之后才允许用原始事件比较。
// 90d / all 永久不可比（前者上周期必然已超出 90 天 raw 保留，后者无固定长度）。
function canCompareRaw(query, today, rawFromDay) {
  if (!isPlainObject(query)) return false;
  var range = query.range;
  if (!has(RANGES, range)) return false;
  if (range === '90d' || range === 'all') return false;

  var todayDay = String(today === undefined || today === null ? '' : today);
  var rawStart = String(rawFromDay === undefined || rawFromDay === null ? '' : rawFromDay);
  if (!time.isDayString(todayDay) || !time.isDayString(rawStart)) return false;

  var count = time.rangeDayCount(range);
  if (!(count >= 1)) return false;
  var previousStart = time.shiftDay(todayDay, 1 - 2 * count);
  return previousStart >= rawStart;
}

// 公开国家 DTO：max(page_views, visitor_days) < 5 时完全不披露数字或热力值。
// 只输出固定三字段，绝不透传 city 等内部列。
function publicCountry(row) {
  if (!isPlainObject(row)) return null;
  var key = typeof row.key === 'string' ? row.key.trim() : '';
  if (!key) return null;
  var views = Number(row.views);
  var visitorDays = Number(row.visitorDays);
  if (!isUsableCount(views) || !isUsableCount(visitorDays)) return null;
  var roundedViews = Math.floor(views);
  var roundedVisitorDays = Math.floor(visitorDays);
  var largest = roundedViews > roundedVisitorDays ? roundedViews : roundedVisitorDays;
  if (largest < SMALL_COHORT_MIN) return null;
  return { key: key, views: roundedViews, visitorDays: roundedVisitorDays };
}

// 日均：分母是请求窗口的自然日数（含零浏览日与今天残日），不是「有访问的天数」。
function averageDaily(total, days) {
  var denominator = 0;
  if (typeof days === 'number') denominator = days;
  else if (Array.isArray(days)) denominator = days.length;
  if (!(denominator > 0)) return 0;
  var value = Number(total);
  if (!isFinite(value) || value < 0) return 0;
  return value / denominator;
}

module.exports = {
  RANGES: RANGES,
  DIMENSIONS: DIMENSIONS,
  DEVICES: DEVICES,
  SMALL_COHORT_MIN: SMALL_COHORT_MIN,
  normalizeQuery: normalizeQuery,
  activeFilterCount: activeFilterCount,
  canCompareRaw: canCompareRaw,
  publicCountry: publicCountry,
  averageDaily: averageDaily,
};
