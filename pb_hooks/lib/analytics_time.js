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
// 展开；rangeDayCount('all') 只返回安全下限 1，绝不能被当成全年数据。
var RANGE_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
};

function pad2(value) {
  return (value < 10 ? '0' : '') + value;
}

function isDayString(value) {
  return typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value);
}

function rangeDayCount(range) {
  var count = RANGE_DAYS[range];
  return typeof count === 'number' ? count : 1;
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
// range 由 normalizeQuery 白名单校验；此处对未知值只提供 1 天下限。
function windowForRange(range, now) {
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
  localDay: localDay,
  isDayString: isDayString,
  rangeDayCount: rangeDayCount,
  shiftDay: shiftDay,
  utcBoundary: utcBoundary,
  windowForRange: windowForRange,
};
