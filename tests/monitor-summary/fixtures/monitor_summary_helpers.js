'use strict';

// B12（2026-11-28 后端可靠性与性能计划第 12 项）隔离实例辅助模块。
//
// 由 tests/monitor-summary/harness.mjs 复制进临时实例的 pb_hooks 目录，
// 文件名不以 .pb.js 结尾，因此不会被当成 hook 加载；只由夹具 `require`。
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * countingDao：包住真实 DAO，统计调用次数与真正传进 JS 的行数；
//   * legacyPublicStatus：冻结 2026-11 变更前的公开状态算法，作为旧实现对照；
//   * compare：在同一次请求、同一份数据上跑旧实现与新实现，供逐字段比较。

// 旧实现的公开目标映射（冻结副本）。故意不 require 被测模块：对照实现必须停在
// 变更前的口径上，否则被测模块改了映射，这里会跟着漂移而失去对照意义。
var PUBLIC_TARGETS = [
  { key: 'site', target: 'site_http', label: '站点页面' },
  { key: 'api', target: 'pb_self', label: 'API 与数据库' },
  { key: 'gateway', target: 'admin_auth', label: '认证与邮件网关' },
];

function shortSql(sql) {
  var text = String(sql || '').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? text.slice(0, 160) + '…' : text;
}

// 统计口径：
//   calls       = 每一次 DAO 读/写调用（findRecordsByFilter / newQuery(...).all 等）
//   readCalls   = 其中的读调用
//   writeCalls  = 其中的写调用（公开状态路径必须为 0）
//   rows        = 真正 materialize 到 JS 数组/记录里的行数合计
//   sampleRows  = monitor_samples 的行数
//   hostRows    = monitor_host_samples 的行数
//   queries     = 逐条调用明细（便于断言「1 摘要 + 3 近期 + 1 主机」的形状）
function countingDao(realDao) {
  var stats = {
    calls: 0,
    readCalls: 0,
    writeCalls: 0,
    rows: 0,
    sampleRows: 0,
    hostRows: 0,
    queries: [],
  };

  function labelOfSql(sql) {
    if (sql.indexOf('monitor_host_samples') !== -1) return 'monitor_host_samples';
    if (sql.indexOf('monitor_samples') !== -1) return 'monitor_samples';
    return 'sql';
  }

  function record(kind, label, rows, detail) {
    stats.calls += 1;
    if (kind === 'write') {
      stats.writeCalls += 1;
    } else {
      stats.readCalls += 1;
      stats.rows += rows;
      if (label === 'monitor_samples') stats.sampleRows += rows;
      if (label === 'monitor_host_samples') stats.hostRows += rows;
    }
    if (stats.queries.length < 64) {
      stats.queries.push({ kind: kind, label: label, rows: rows, detail: detail });
    }
  }

  var proxy = {
    findRecordsByFilter: function (collection, filter, sort, limit, offset, params) {
      var rows = realDao.findRecordsByFilter(collection, filter, sort, limit, offset, params);
      var count = rows ? rows.length : 0;
      record('read', String(collection), count, 'findRecordsByFilter(' + String(collection) + ', sort=' + String(sort) + ', limit=' + String(limit) + ')');
      return rows;
    },
    findFirstRecordByFilter: function (collection, filter, params) {
      var row = realDao.findFirstRecordByFilter(collection, filter, params);
      record('read', String(collection), row ? 1 : 0, 'findFirstRecordByFilter(' + String(collection) + ')');
      return row;
    },
    db: function () {
      var db = realDao.db();
      return {
        newQuery: function (sql) {
          var query = db.newQuery(sql);
          var label = labelOfSql(String(sql));
          var api = {
            bind: function (params) {
              query.bind(params);
              return api;
            },
            all: function (rows) {
              query.all(rows);
              record('read', label, rows ? rows.length : 0, 'newQuery: ' + shortSql(sql));
              return rows;
            },
            one: function (row) {
              query.one(row);
              record('read', label, row ? 1 : 0, 'newQuery.one: ' + shortSql(sql));
              return row;
            },
            execute: function () {
              query.execute();
              record('write', label, 0, 'newQuery.execute: ' + shortSql(sql));
              return null;
            },
          };
          return api;
        },
      };
    },
  };

  return { dao: proxy, stats: stats };
}

// ---- 旧实现（2026-11 变更前）逐函数冻结，仅用于新旧响应对照 ----

function legacyLatestSample(dao, target) {
  var rows = dao.findRecordsByFilter('monitor_samples', 'target = {:target}', '-created', 1, 0, { target: target });
  return rows && rows.length ? rows[0] : null;
}

function legacyRecentSamples(dao, target, limit) {
  var rows = dao.findRecordsByFilter('monitor_samples', 'target = {:target}', '-created', limit, 0, { target: target });
  var out = [];
  for (var i = rows.length - 1; i >= 0; i--) {
    out.push({ t: rows[i].getString('created'), ok: rows[i].getBool('ok'), ms: rows[i].getInt('latency_ms') });
  }
  return out;
}

function legacyAggregate(dao, target, sinceMs, now) {
  var cutoff = new Date(now - sinceMs).toISOString().replace('T', ' ');
  var rows = dao.findRecordsByFilter('monitor_samples', 'target = {:target} && created >= {:cutoff}', 'created', 10080, 0, { target: target, cutoff: cutoff });
  var total = rows.length;
  var okCount = 0;
  var latencies = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getBool('ok')) okCount++;
    latencies.push(rows[i].getInt('latency_ms'));
  }
  latencies.sort(function (a, b) { return a - b; });
  function pct(p) {
    if (!latencies.length) return 0;
    var idx = Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1);
    return latencies[Math.max(0, idx)];
  }
  return {
    total: total,
    okCount: okCount,
    uptime: total ? Math.round((okCount / total) * 1000) / 10 : null,
    avgMs: total ? Math.round(latencies.reduce(function (a, b) { return a + b; }, 0) / total) : null,
    p50Ms: latencies.length ? pct(50) : null,
    p95Ms: latencies.length ? pct(95) : null,
  };
}

function legacyLatestHost(dao) {
  var rows = dao.findRecordsByFilter('monitor_host_samples', 'id != ""', '-created', 1, 0);
  return rows && rows.length ? rows[0] : null;
}

function legacyHostSnapshot(dao) {
  var s = null;
  try { s = legacyLatestHost(dao); } catch (_) {}
  if (!s) return null;
  return {
    cpuPct: Math.round(s.get('cpu_pct') * 10) / 10,
    memPct: Math.round(s.get('mem_pct') * 10) / 10,
    diskPct: Math.round(s.get('disk_pct') * 10) / 10,
    rxKbps: Math.round(s.get('net_rx_kbps')),
    txKbps: Math.round(s.get('net_tx_kbps')),
    load1: Math.round(s.get('load1') * 100) / 100,
    at: s.getString('created'),
  };
}

function legacyPublicStatus(dao, now) {
  var services = [];
  for (var i = 0; i < PUBLIC_TARGETS.length; i++) {
    var meta = PUBLIC_TARGETS[i];
    var latest = null;
    try { latest = legacyLatestSample(dao, meta.target); } catch (_) {}
    var agg24 = null;
    try { agg24 = legacyAggregate(dao, meta.target, 24 * 3600 * 1000, now); } catch (_) {}
    var recent = [];
    try { recent = legacyRecentSamples(dao, meta.target, 60); } catch (_) {}
    services.push({
      key: meta.key,
      label: meta.label,
      ok: latest ? latest.getBool('ok') : null,
      latencyMs: latest ? latest.getInt('latency_ms') : null,
      lastCheck: latest ? latest.getString('created') : null,
      uptime24h: agg24 ? agg24.uptime : null,
      avgLatency24h: agg24 ? agg24.avgMs : null,
      recent: recent,
    });
  }
  var allOk = services.every(function (s) { return s.ok === true; });
  var anyDown = services.some(function (s) { return s.ok === false; });
  return {
    now: new Date(now).toISOString(),
    overall: allOk ? 'operational' : (anyDown ? 'outage' : 'unknown'),
    services: services,
    host: legacyHostSnapshot(dao),
  };
}

// 同一份数据、同一个注入时钟：旧实现 vs 新实现（冷/热缓存），并附统计。
function compare(realDao, nowMs) {
  var lib = require(__hooks + '/lib/monitor_lib.js');
  if (typeof lib.buildPublicStatus !== 'function') {
    throw new Error('buildPublicStatus is not exported by monitor_lib.js');
  }
  var now = Number(nowMs);
  if (!isFinite(now) || now <= 0) now = Date.now();

  var legacyCounter = countingDao(realDao);
  var legacy = legacyPublicStatus(legacyCounter.dao, now);

  var coldCounter = countingDao(realDao);
  var cache = {};
  var coldStarted = Date.now();
  var next = lib.buildPublicStatus(coldCounter.dao, cache, now);
  var coldMs = Date.now() - coldStarted;

  var hotCounter = countingDao(realDao);
  var hotStarted = Date.now();
  var hot = lib.buildPublicStatus(hotCounter.dao, cache, now + 1000);
  var hotMs = Date.now() - hotStarted;

  return {
    now: now,
    legacy: legacy,
    next: next,
    hot: hot,
    stats: { legacy: legacyCounter.stats, cold: coldCounter.stats, hot: hotCounter.stats },
    timings: { coldMs: coldMs, hotMs: hotMs },
  };
}

module.exports = {
  PUBLIC_TARGETS: PUBLIC_TARGETS,
  countingDao: countingDao,
  legacyPublicStatus: legacyPublicStatus,
  compare: compare,
};
