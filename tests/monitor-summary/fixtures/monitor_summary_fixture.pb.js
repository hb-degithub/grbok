/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// B12（2026-11-28 后端可靠性与性能计划第 12 项）监控摘要夹具 —— 仅隔离测试实例加载。
//
// 由 tests/monitor-summary/harness.mjs 复制进临时实例的 pb_hooks 目录，
// 生产 PocketBase 不会加载本文件（tests/ 不属于部署产物）。
//
// 职责：
//   * 造 admin 账号并直接签发 token（后台 P50/P95 回归用）；
//   * 灌 3 目标 × 1440 样本、同刻采样、24h 边界、舍入、主机快照等合成语料；
//   * 在同一请求内跑旧实现与新实现，返回响应 + DAO 调用/行数统计。
//
// PB 0.22 JSVM 陷阱（与 tests/bookmark-count 一致）：routerAdd 回调按源码字符串
// 在请求级 runtime 重新 eval，访问不到本文件 IIFE 的闭包变量与函数；共享逻辑
// 放在 b12_monitor_summary_helpers.js（普通 .js，由回调 require）。
(function () {
  routerAdd('POST', '/api/test/monitor-summary/bootstrap', function (c) {
    var email = 'b12-monitor-admin@example.local';
    var dao = $app.dao();
    var collection = dao.findCollectionByNameOrId('users');
    var record = null;
    try {
      record = dao.findFirstRecordByFilter('users', 'email = {:email}', { email: email });
    } catch (_) {
      record = null;
    }
    if (!record) record = new Record(collection);
    record.set('email', email);
    record.set('name', 'B12 Monitor Admin');
    if (!String(record.getString('username') || '')) {
      record.set('username', 'b12_monitor_admin');
    }
    record.set('role', 'admin');
    record.set('verified', true);
    record.setPassword('B12Test12345!');
    try { record.refreshTokenKey(); } catch (_) {}
    dao.saveRecord(record);
    // 生产库至少有 settings 行；探针 pb_self 用一次 settings 读做存活性采样，
    // 这里补一条哨兵行让 runProbes 的 pb_self 分支确定成功。
    try {
      dao.db().newQuery(
        "INSERT OR IGNORE INTO settings (id, created, updated, key, value, description)"
          + " VALUES ('b12settings', strftime('%Y-%m-%d %H:%M:%fZ','now'), strftime('%Y-%m-%d %H:%M:%fZ','now'),"
          + " 'b12_probe_sentinel', '\"ok\"', 'B12 probe sentinel')",
      ).execute();
    } catch (_) {}
    return c.json(200, {
      ok: true,
      id: String(record.id),
      token: String($tokens.recordAuthToken($app, record)),
    });
  });

  // 清空监控两张表，保证每个场景从确定状态开始。
  routerAdd('POST', '/api/test/monitor-summary/reset', function (c) {
    $app.dao().db().newQuery('DELETE FROM monitor_samples').execute();
    $app.dao().db().newQuery('DELETE FROM monitor_host_samples').execute();
    return c.json(200, { ok: true });
  });

  // 合成样本序列（一条递归 CTE）：created 从 start 起按 stepMs 递增，
  // 或全部落在同一个 created（同刻采样）；n % failEvery == 0 记为失败。
  routerAdd('POST', '/api/test/monitor-summary/series', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 65536) || '{}') || {}; } catch (_) { body = {}; }
    var target = String(body.target || '');
    var count = Number(body.count || 0);
    var tag = String(body.tag || 's');
    var fixedCreated = String(body.created || '');
    var start = String(body.start || '');
    var stepMs = Number(body.stepMs);
    if (!isFinite(stepMs)) stepMs = 0;
    var failEvery = Number(body.failEvery || 0);
    var latencyBase = Number(body.latencyBase || 0);
    var latencyStep = Number(body.latencyStep);
    if (typeof body.latencyStep === 'undefined') latencyStep = 1;

    if (!/^[a-z0-9_]{1,40}$/.test(target)) return c.json(400, { ok: false, error: 'INVALID_TARGET' });
    if (!(count >= 1 && count <= 10000)) return c.json(400, { ok: false, error: 'INVALID_COUNT' });
    if (!/^[A-Za-z0-9]{1,8}$/.test(tag)) return c.json(400, { ok: false, error: 'INVALID_TAG' });
    if (!isFinite(stepMs) || stepMs < 0) return c.json(400, { ok: false, error: 'INVALID_STEP' });
    if (!(failEvery >= 0 && failEvery <= 10000)) return c.json(400, { ok: false, error: 'INVALID_FAIL_EVERY' });
    if (!isFinite(latencyBase) || !isFinite(latencyStep)) return c.json(400, { ok: false, error: 'INVALID_LATENCY' });
    if (fixedCreated) {
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?Z?$/.test(fixedCreated)) {
        return c.json(400, { ok: false, error: 'INVALID_CREATED' });
      }
    } else if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?Z?$/.test(start)) {
      return c.json(400, { ok: false, error: 'INVALID_START' });
    }

    var params = {
      count: count,
      tag: tag,
      target: target,
      failEvery: failEvery,
      latencyBase: latencyBase,
      latencyStep: latencyStep,
    };
    var createdExpr;
    if (fixedCreated) {
      createdExpr = '{:created}';
      params.created = fixedCreated;
    } else {
      createdExpr = "strftime('%Y-%m-%d %H:%M:%fZ', {:start}, printf('+%.3f seconds', (n - 1) * {:stepMs} / 1000.0))";
      params.start = start;
      params.stepMs = stepMs;
    }
    var sql = 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < {:count})'
      + ' INSERT INTO monitor_samples (id, created, updated, target, ok, latency_ms, status_code, error)'
      + " SELECT printf('b12%s%05d', {:tag}, n),"
      + '        ' + createdExpr + ','
      + "        strftime('%Y-%m-%d %H:%M:%fZ','now'),"
      + '        {:target},'
      + '        CASE WHEN {:failEvery} > 0 AND (n % {:failEvery}) = 0 THEN 0 ELSE 1 END,'
      + '        {:latencyBase} + (n - 1) * {:latencyStep},'
      + '        200,'
      + "        ''"
      + ' FROM seq';
    $app.dao().db().newQuery(sql).bind(params).execute();
    return c.json(200, { ok: true, inserted: count });
  });

  // 显式行（边界/同刻/舍入等小批量场景）。
  routerAdd('POST', '/api/test/monitor-summary/rows', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 65536) || '{}') || {}; } catch (_) { body = {}; }
    var rows = body.rows;
    var tag = String(body.tag || 'r');
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 500) {
      return c.json(400, { ok: false, error: 'INVALID_ROWS' });
    }
    if (!/^[A-Za-z0-9]{1,8}$/.test(tag)) return c.json(400, { ok: false, error: 'INVALID_TAG' });

    var inserted = 0;
    $app.dao().runInTransaction(function (txDao) {
      var db = txDao.db();
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i] || {};
        var target = String(row.target || '');
        var created = String(row.created || '');
        var ok = row.ok === false || row.ok === 0 ? 0 : 1;
        var latency = Number(row.latency || 0);
        if (!/^[a-z0-9_]{1,40}$/.test(target)) throw new Error('INVALID_ROW_TARGET');
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?Z?$/.test(created)) throw new Error('INVALID_ROW_CREATED');
        if (!isFinite(latency) || latency < 0) throw new Error('INVALID_ROW_LATENCY');
        db.newQuery(
          'INSERT INTO monitor_samples (id, created, updated, target, ok, latency_ms, status_code, error)'
            + " VALUES ({:id}, {:created}, {:created}, {:target}, {:ok}, {:latency}, 200, '')",
        ).bind({
          id: 'b12' + tag + ('0000' + i).slice(-5),
          created: created,
          target: target,
          ok: ok,
          latency: latency,
        }).execute();
        inserted += 1;
      }
    });
    return c.json(200, { ok: true, inserted: inserted });
  });

  // 宿主机快照行。
  routerAdd('POST', '/api/test/monitor-summary/host', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 65536) || '{}') || {}; } catch (_) { body = {}; }
    var rows = body.rows;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) {
      return c.json(400, { ok: false, error: 'INVALID_ROWS' });
    }
    var inserted = 0;
    $app.dao().runInTransaction(function (txDao) {
      var db = txDao.db();
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i] || {};
        var created = String(row.created || '');
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{3})?Z?$/.test(created)) {
          throw new Error('INVALID_ROW_CREATED');
        }
        db.newQuery(
          'INSERT INTO monitor_host_samples (id, created, updated, cpu_pct, mem_pct, mem_used_mb, mem_total_mb, net_rx_kbps, net_tx_kbps, disk_pct, load1, cpu_cores)'
            + ' VALUES ({:id}, {:created}, {:created}, {:cpu}, {:mem}, {:memUsed}, {:memTotal}, {:rx}, {:tx}, {:disk}, {:load}, {:cores})',
        ).bind({
          id: 'b12h' + ('0000' + i).slice(-5),
          created: created,
          cpu: Number(row.cpuPct || 0),
          mem: Number(row.memPct || 0),
          memUsed: Number(row.memUsedMb || 0),
          memTotal: Number(row.memTotalMb || 0),
          rx: Number(row.rxKbps || 0),
          tx: Number(row.txKbps || 0),
          disk: Number(row.diskPct || 0),
          load: Number(row.load1 || 0),
          cores: Number(row.cpuCores || 0),
        }).execute();
        inserted += 1;
      }
    });
    return c.json(200, { ok: true, inserted: inserted });
  });

  // 当前样本分布（断言探针写入用）。
  routerAdd('GET', '/api/test/monitor-summary/counts', function (c) {
    var rows = arrayOf(new DynamicModel({ target: '', total: 0 }));
    $app.dao().db().newQuery('SELECT target AS target, COUNT(*) AS total FROM monitor_samples GROUP BY target ORDER BY target').all(rows);
    var hosts = arrayOf(new DynamicModel({ total: 0 }));
    $app.dao().db().newQuery('SELECT COUNT(*) AS total FROM monitor_host_samples').all(hosts);
    var byTarget = {};
    var total = 0;
    for (var i = 0; i < rows.length; i++) {
      byTarget[String(rows[i].target)] = Number(rows[i].total);
      total += Number(rows[i].total);
    }
    return c.json(200, { ok: true, total: total, byTarget: byTarget, hosts: Number(hosts[0].total) });
  });

  // 摘要查询的 EXPLAIN QUERY PLAN。SQL 字面量与 lib/monitor_lib.js 的 summarize24h
  // 完全一致（静态契约固定了实现体内的片段），用同一字面量解释真实执行计划。
  routerAdd('GET', '/api/test/monitor-summary/explain', function (c) {
    var targets = ['site_http', 'pb_self', 'admin_auth'];
    var placeholders = [];
    var params = { cutoff: '2000-01-01 00:00:00' };
    for (var i = 0; i < targets.length; i++) {
      placeholders.push('{:t' + i + '}');
      params['t' + i] = targets[i];
    }
    var sql = 'EXPLAIN QUERY PLAN SELECT target AS target, COUNT(*) AS total, '
      + 'SUM(CASE WHEN ok THEN 1 ELSE 0 END) AS ok_count, '
      + 'AVG(CAST(latency_ms AS INTEGER)) AS avg_ms '
      + 'FROM monitor_samples '
      + 'WHERE created >= {:cutoff} AND target IN (' + placeholders.join(', ') + ') '
      + 'GROUP BY target';
    var rows = arrayOf(new DynamicModel({ id: 0, parent: 0, notused: 0, detail: '' }));
    $app.dao().db().newQuery(sql).bind(params).all(rows);
    var details = [];
    for (var j = 0; j < rows.length; j++) details.push(String(rows[j].detail || ''));
    return c.json(200, { ok: true, details: details });
  });

  // 旧实现 vs 新实现：同一份数据、同一个注入时钟。
  routerAdd('GET', '/api/test/monitor-summary/compare', function (c) {
    var helpers = require(__hooks + '/b12_monitor_summary_helpers.js');
    var now = Number(c.queryParam('now') || 0);
    try {
      return c.json(200, helpers.compare($app.dao(), now));
    } catch (err) {
      return c.json(500, { ok: false, error: String(err && err.message || err).slice(0, 300) });
    }
  });

  // 冷/热/旧实现的分时基准（Node 侧取多次中位数）。
  routerAdd('POST', '/api/test/monitor-summary/bench', function (c) {
    var body = {};
    try { body = JSON.parse(readerToString(c.request().body, 8192) || '{}') || {}; } catch (_) { body = {}; }
    var mode = String(body.mode || 'cold');
    var iterations = Number(body.iterations || 10);
    if (!(iterations >= 1 && iterations <= 500)) return c.json(400, { ok: false, error: 'INVALID_ITERATIONS' });
    var now = Number(body.now || 0) || Date.now();
    var lib = require(__hooks + '/lib/monitor_lib.js');
    var helpers = require(__hooks + '/b12_monitor_summary_helpers.js');
    var dao = $app.dao();
    var started = Date.now();
    if (mode === 'cold') {
      for (var i = 0; i < iterations; i++) lib.buildPublicStatus(dao, {}, now);
    } else if (mode === 'hot') {
      var cache = {};
      lib.buildPublicStatus(dao, cache, now);
      for (var j = 0; j < iterations; j++) lib.buildPublicStatus(dao, cache, now + 1);
    } else if (mode === 'legacy') {
      for (var k = 0; k < iterations; k++) helpers.legacyPublicStatus(dao, now);
    } else {
      return c.json(400, { ok: false, error: 'INVALID_MODE' });
    }
    return c.json(200, { ok: true, mode: mode, iterations: iterations, ms: Date.now() - started });
  });

  // 清掉公开状态的生产 globalThis 缓存（同进程顺序请求会复用同一个 executor VM）。
  routerAdd('POST', '/api/test/monitor-summary/clear-cache', function (c) {
    globalThis.__monitorPublicCache = { t: 0, payload: null };
    return c.json(200, { ok: true });
  });

  // 跑一次真实探针（写 3 条样本），用于证明每分钟采样写入不属于公开状态请求路径。
  routerAdd('POST', '/api/test/monitor-summary/probe', function (c) {
    var lib = require(__hooks + '/lib/monitor_lib.js');
    lib.runProbes();
    return c.json(200, { ok: true });
  });
})();
