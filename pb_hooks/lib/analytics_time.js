'use strict';

// 固定 +08:00 日历窗口工具（Asia/Shanghai，无夏令时）。
//
// 纯函数：只做 UTC 毫秒运算，不读进程时区，不访问 PocketBase 运行时全局
// （DAO / security / HTTP），因此 Node 测试与 PB JSVM 都能加载。
// 禁止用 setDate/setMonth 做跨本地 DST 的日期偏移：本模块把「上海自然日」
// 统一映射为 UTC 毫秒，偏移量恒为 480 分钟。
//
// PB JSVM 兼容：CommonJS 导出；不使用原生数组方法（map/filter/forEach 等），
// 循环一律用 for。

var OFFSET_MINUTES = 8 * 60;
var OFFSET_MS = OFFSET_MINUTES * 60000;
var DAY_MS = 86400000;

// 固定日历窗口长度。'all' 不是固定窗口：由调用方按 analytics_meta.source_min_day
// 展开。rangeDayCount('all') 显式返回 null，windowForRange('all') 直接抛错——
// 全历史绝不能静默退化成 1 天（那会让「全部时间」看起来像「今天」）。
var RANGE_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
};

var ALL_REQUIRES_SOURCE_MIN_DAY = 'ALL_REQUIRES_SOURCE_MIN_DAY';

function pad2(value) {
  return (value < 10 ? '0' : '') + value;
}

function isDayString(value) {
  return typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value);
}

// 'all' 返回 null（长度取决于 source_min_day）；未知 range 抛错，不做 1 天兜底。
function rangeDayCount(range) {
  if (range === 'all') return null;
  var count = RANGE_DAYS[range];
  if (typeof count !== 'number') throw new TypeError('Unknown range: ' + String(range));
  return count;
}

// '2026-11-20' -> [2026, 11, 20]；非法格式直接抛错，不做静默归一。
function parseDay(day) {
  if (!isDayString(day)) throw new TypeError('Invalid day: ' + String(day));
  var year = Number(day.slice(0, 4));
  var month = Number(day.slice(5, 7));
  var date = Number(day.slice(8, 10));
  var utc = Date.UTC(year, month - 1, date);
  var check = new Date(utc);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== date
  ) {
    throw new TypeError('Invalid day: ' + day);
  }
  return [year, month, date];
}

// 非抛出版校验：格式合法且日历上真实存在（拒绝 2026-02-31 / 2026-13-01）。
// 供筛选/比较等「非法输入返回 false」的调用方使用，避免把异常抛给路由层。
function isValidDay(value) {
  if (!isDayString(value)) return false;
  try {
    parseDay(value);
    return true;
  } catch (_) {
    return false;
  }
}

// 上海自然日 00:00 对应的 UTC 毫秒。
function dayStartUtcMs(day) {
  var parts = parseDay(day);
  return Date.UTC(parts[0], parts[1] - 1, parts[2]) - OFFSET_MS;
}

function dateToMs(date) {
  var value = date && typeof date.getTime === 'function' ? date.getTime() : NaN;
  if (!isFinite(value)) throw new TypeError('localDay requires a valid Date');
  return value;
}

function localDay(date) {
  var shifted = new Date(dateToMs(date) + OFFSET_MS);
  return shifted.getUTCFullYear()
    + '-' + pad2(shifted.getUTCMonth() + 1)
    + '-' + pad2(shifted.getUTCDate());
}

// 以固定 24h 纯 UTC 算术平移自然日；不经过本地时区，故无 DST 风险。
function shiftDay(day, amount) {
  var delta = Number(amount);
  if (!isFinite(delta)) throw new TypeError('Invalid shift amount: ' + String(amount));
  var parts = parseDay(day);
  var base = Date.UTC(parts[0], parts[1] - 1, parts[2]);
  return localDay(new Date(base + Math.floor(delta) * DAY_MS));
}

// 上海自然日 00:00 的 UTC 边界，格式与 PocketBase created 字段一致：
// 'YYYY-MM-DD HH:MM:SS'（UTC）。
function utcBoundary(day) {
  return new Date(dayStartUtcMs(day)).toISOString().replace('T', ' ').slice(0, 19);
}

// [from, toExclusive) 覆盖 count 个上海自然日，且包含 now 所在的残日。
// range 由 normalizeQuery 白名单校验。'all' 没有固定长度：必须走
// analytics_meta.source_min_day 展开，因此这里显式抛错而不是返回 1 天。
function windowForRange(range, now) {
  if (range === 'all') {
    var error = new Error(
      ALL_REQUIRES_SOURCE_MIN_DAY
      + ': all-history window must be derived from analytics_meta.source_min_day'
    );
    error.code = ALL_REQUIRES_SOURCE_MIN_DAY;
    throw error;
  }
  var count = rangeDayCount(range);
  var end = localDay(now);
  var start = shiftDay(end, 1 - count);
  var days = [];
  for (var i = 0; i < count; i++) days.push(shiftDay(start, i));
  return {
    from: utcBoundary(start),
    toExclusive: utcBoundary(shiftDay(end, 1)),
    days: days,
    today: end,
  };
}

module.exports = {
  OFFSET_MINUTES: OFFSET_MINUTES,
  DAY_MS: DAY_MS,
  ALL_REQUIRES_SOURCE_MIN_DAY: ALL_REQUIRES_SOURCE_MIN_DAY,
  localDay: localDay,
  isDayString: isDayString,
  isValidDay: isValidDay,
  rangeDayCount: rangeDayCount,
  shiftDay: shiftDay,
  utcBoundary: utcBoundary,
  windowForRange: windowForRange,
};
