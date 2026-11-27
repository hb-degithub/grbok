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
var MAX_REGION = 32;

// postId 与 stats_lib 的 slug/记录 ID 口径一致（64 字符），复用常量而不是写死字面量。
var POST_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]{1,' + MAX_POST_ID + '}$');

// 与 pb_hooks/lib/stats_lib.js 的 PATH_ALLOWED_PATTERN / PATH_BAD_ESCAPE_PATTERN 逐字
// 一致：筛选口径必须等于 page_views.path 的写入口径，否则合法路径查不到行，非法
// 路径却能进入查询绑定。stats_lib 依赖 PocketBase 全局，不能 require，只能同步常量；
// tests/frontend-backend/analytics_contract_test.cjs 用同一组正反例锁定两者一致。
var PATH_ALLOWED_PATTERN = /^[A-Za-z0-9\-._~!$&'()*+,;=:@\/%?#\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+$/;
var PATH_BAD_ESCAPE_PATTERN = /%(?![0-9A-Fa-f]{2})/;

// 与 stats_lib.safeReferrerOrigin 入库口径一致：只保留 scheme://host。
var ORIGIN_PATTERN = /^(https?):\/\/([^\/?#\\\s]+)(?:[\/?#]|$)/i;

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

// compare 是可选开关：缺省/空值一律 false（不做环比），已知形式按语义映射；
// 其余显式提供的值（'yes'、2、[] 等）返回 null，由 normalizeQuery 判为
// INVALID_FILTER——静默降级成 false 会让客户端以为「环比已关闭」而不是参数写错。
function parseCompare(value) {
  if (value === undefined || value === null || value === '') return false;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== 'string') return null;
  var text = value.trim().toLowerCase();
  if (!text) return false;
  if (text === '1' || text === 'true' || text === 'previous' || text === 'on') return true;
  if (text === '0' || text === 'false' || text === 'off') return false;
  return null;
}

function isValidPath(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_PATH) return false;
  if (value.charAt(0) !== '/' || value.indexOf('//') === 0) return false;
  if (value.indexOf('..') !== -1 || value.indexOf('\\') !== -1) return false;
  if (!PATH_ALLOWED_PATTERN.test(value)) return false;
  if (PATH_BAD_ESCAPE_PATTERN.test(value)) return false;
  return true;
}

// 只接受 origin（丢弃 path/query/fragment），口径与 stats_lib.safeReferrerOrigin 的
// 入库值一致：scheme 转小写，host 大小写原样保留；userinfo、反斜杠、空白、控制字符
// 一律拒绝，不做「宽松归一」。
function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  var source = value.trim();
  if (!source) return null;
  if (/[\u0000-\u001f\u007f]/.test(source)) return null;
  var match = ORIGIN_PATTERN.exec(source);
  if (!match || !match[2] || match[2].indexOf('@') !== -1) return null;
  var origin = match[1].toLowerCase() + '://' + match[2];
  return origin.length <= MAX_ORIGIN ? origin : null;
}

// region 过滤只接受汇总键的 country|region_code 形式（如 CN|beijing）。
// 裸 region 无法唯一定位国家，必须 INVALID_FILTER；region 段上限 32 字符。
function normalizeRegion(value) {
  if (typeof value !== 'string') return null;
  var text = value.trim();
  if (!text) return null;
  var pipe = text.indexOf('|');
  if (pipe === -1) return null;
  var country = text.slice(0, pipe);
  var region = text.slice(pipe + 1);
  if (!/^[A-Za-z]{2}$/.test(country)) return null;
  if (region.length === 0 || region.length > MAX_REGION) return null;
  if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]+$/.test(region)) return null;
  return country.toUpperCase() + '|' + region;
}

// 读取筛选值：优先顶层键（URL 平铺写法），其次 filters 对象。
// 空字符串（含纯空白）与 null/undefined 一律视为「未提供」：此时继续尝试 filters
// 里的同名值，两侧都为空才真正忽略。
function isEmptyFilterValue(value) {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && value.trim() === '';
}

function readFilterValue(source, name) {
  var raw = source[name];
  if (isEmptyFilterValue(raw)) {
    raw = isPlainObject(source.filters) ? source.filters[name] : undefined;
  }
  if (isEmptyFilterValue(raw)) return undefined;
  return raw;
}

function normalizeFilters(source) {
  var filters = {};

  var postId = readFilterValue(source, 'postId');
  if (postId !== undefined) {
    if (typeof postId !== 'string') return invalid('INVALID_FILTER');
    var postIdText = postId.trim();
    if (postIdText) {
      if (!POST_ID_PATTERN.test(postIdText)) return invalid('INVALID_FILTER');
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

  // country 与 region 同时显式提供时必须一致：region 汇总键是 country|region_code，
  // 前缀冲突的行永远查不到，属于客户端参数错误，失败关闭而不是静默取其一。
  if (filters.country !== undefined && filters.region !== undefined) {
    if (filters.region.indexOf(filters.country + '|') !== 0) return invalid('INVALID_FILTER');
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

  var compare = parseCompare(source.compare);
  if (compare === null) return invalid('INVALID_FILTER');

  var query = {
    range: range,
    filters: normalizedFilters.filters,
    compare: compare,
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

// 上周期排除今天（今天的自然日尚未结束，不能参与环比）：只剩 count-1 个完整
// 自然日，起点 = shiftDay(today, 2 - 2*count)。例如 7d 且 today=2026-11-26：
// 当前窗口 11-20..11-26，上周期 11-14..11-19。
// 只有该区间整体落在 raw 保留边界（rawFromDay，含）之后才允许用原始事件比较。
// 90d / all 永久不可比（前者上周期必然已超出 90 天 raw 保留，后者无固定长度）。
// 非法 today/rawFromDay 一律返回 false，绝不把异常抛给路由层。
function canCompareRaw(query, today, rawFromDay) {
  if (!isPlainObject(query)) return false;
  var range = query.range;
  if (!has(RANGES, range)) return false;
  if (range === '90d' || range === 'all') return false;

  if (!time.isValidDay(today) || !time.isValidDay(rawFromDay)) return false;
  var count = time.rangeDayCount(range);
  if (!(count >= 2)) return false;

  var previousStart;
  try {
    previousStart = time.shiftDay(today, 2 - 2 * count);
  } catch (_) {
    // 格式合法但日历不存在（2026-02-31）：失败关闭，不抛错。
    return false;
  }
  return previousStart >= rawFromDay;
}

// 公开国家 DTO：max(page_views, visitor_days) < 5 时完全不披露数字或热力值。
// views/visitorDays 必须是真实 number（有限、非负）：Number(null)===0、
// Number(true)===1 会把缺失值伪造为「0 浏览」，从而骗过小样本抑制，
// 因此这里绝不做强转，非 number 一律不披露。只输出固定三字段，绝不透传 city。
function publicCountry(row) {
  if (!isPlainObject(row)) return null;
  var key = typeof row.key === 'string' ? row.key.trim() : '';
  if (!key) return null;
  if (!isUsableCount(row.views) || !isUsableCount(row.visitorDays)) return null;
  var roundedViews = Math.floor(row.views);
  var roundedVisitorDays = Math.floor(row.visitorDays);
  var largest = roundedViews > roundedVisitorDays ? roundedViews : roundedVisitorDays;
  if (largest < SMALL_COHORT_MIN) return null;
  return { key: key, views: roundedViews, visitorDays: roundedVisitorDays };
}

// 日均：分母是请求窗口的自然日数（含零浏览日与今天残日），不是「有访问的天数」。
// total 必须是真实 number（有限、非负）：Number(null)/Number('')/Number(true) 会把
// 「指标不可用」伪造成「0 浏览」，所以非 number 一律返回 null。真实 0 仍返回 0，
// 让「确实没人看」和「查不到/未汇总」在 DTO 里保持可区分。
function averageDaily(total, days) {
  var denominator = 0;
  if (typeof days === 'number') denominator = days;
  else if (Array.isArray(days)) denominator = days.length;
  if (!isUsableCount(denominator) || denominator === 0) return 0;
  if (!isUsableCount(total)) return null;
  return total / denominator;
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
