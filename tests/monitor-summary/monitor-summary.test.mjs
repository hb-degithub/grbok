// B12（计划第 12 项）公开状态 24h 摘要真实 PocketBase 0.22.48 验收。
//
// 覆盖：
//   * 3 目标 × 1440 样本上，旧实现与新实现逐字段比较；
//   * 无样本、部分故障、同刻采样、24 小时边界、舍入、主机快照缺失；
//   * 冷缓存 DAO 调用数（1 摘要 + 3 近期 + 1 主机）与真正传入 JS 的行数（≤184）；
//   * 热缓存 0 次 DAO 调用；后台汇总继续给出 P50/P95；
//   * 生产 HTTP 路由的响应形状、脱敏、10s 缓存，以及冷/热/旧实现分时。
//
// 运行时序证据优先于断言：性能数字以 B12_PERF JSON 行输出到日志。

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MonitorSummaryHarness, log } from './harness.mjs';

const TARGETS = [
  { target: 'site_http', key: 'site', label: '站点页面', base: 20, step: 3, failEvery: 97 },
  { target: 'pb_self', key: 'api', label: 'API 与数据库', base: 2, step: 1, failEvery: 0 },
  { target: 'admin_auth', key: 'gateway', label: '认证与邮件网关', base: 40, step: 2, failEvery: 7 },
];

const HOST_ROW = {
  cpuPct: 42.35,
  memPct: 61.2,
  memUsedMb: 2048,
  memTotalMb: 4096,
  rxKbps: 1234.4,
  txKbps: 567.6,
  diskPct: 33.33,
  load1: 0.876,
  cpuCores: 4,
};

let h = null;

before(async () => {
  h = new MonitorSummaryHarness({});
  await h.start();
}, { timeout: 240000 });

after(async () => {
  if (h) await h.stop();
});

function formatPb(ms) {
  return new Date(ms).toISOString().replace('T', ' ');
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function emit(label, payload) {
  process.stdout.write(`B12_PERF ${JSON.stringify({ label, ...payload })}\n`);
}

/** 逐字段比较，返回可读的差异路径（最多 20 条）。 */
function diffDeep(actual, expected, where = '$', out = []) {
  if (out.length >= 20) return out;
  if (actual === expected) return out;
  if (typeof actual !== typeof expected) {
    out.push(`${where}: type ${typeof actual} !== ${typeof expected}`);
    return out;
  }
  if (actual === null || expected === null) {
    out.push(`${where}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
    return out;
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) {
      out.push(`${where}: array/object mismatch`);
      return out;
    }
    if (actual.length !== expected.length) out.push(`${where}: length ${actual.length} !== ${expected.length}`);
    for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
      diffDeep(actual[i], expected[i], `${where}[${i}]`, out);
    }
    return out;
  }
  if (typeof actual === 'object') {
    const actualKeys = Object.keys(actual).sort();
    const expectedKeys = Object.keys(expected).sort();
    if (actualKeys.join(',') !== expectedKeys.join(',')) {
      out.push(`${where}: keys [${actualKeys.join(',')}] !== [${expectedKeys.join(',')}]`);
    }
    for (const key of actualKeys) {
      if (Object.prototype.hasOwnProperty.call(expected, key)) diffDeep(actual[key], expected[key], `${where}.${key}`, out);
    }
    return out;
  }
  out.push(`${where}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  return out;
}

function assertSameShape(actual, expected, label) {
  const diff = diffDeep(actual, expected);
  assert.equal(diff.length, 0, `${label}: 旧新响应不一致\n${diff.join('\n')}`);
}

/** 冷缓存形状：5 次调用、≤184 行、0 写入；并返回 stats。 */
function assertColdBudget(stats, label) {
  assert.equal(stats.writeCalls, 0, `${label}: 公开状态路径不得写库`);
  assert.equal(stats.calls, 5, `${label}: 冷缓存应为 1 摘要 + 3 近期 + 1 主机 = 5 次 DAO 调用`);
  assert.equal(stats.queries.filter((q) => q.detail.indexOf('newQuery:') === 0).length, 1, `${label}: 只应有一次摘要 SQL`);
  assert.equal(
    stats.queries.filter((q) => q.detail.indexOf('findRecordsByFilter(monitor_samples') === 0).length,
    3,
    `${label}: 每个目标一次近期采样`,
  );
  assert.equal(
    stats.queries.filter((q) => q.detail.indexOf('findRecordsByFilter(monitor_host_samples') === 0).length,
    1,
    `${label}: 只应有一次主机查询`,
  );
  assert.ok(stats.rows <= 184, `${label}: 冷缓存读取 ${stats.rows} 行，超过 184 行上限`);
}

async function seedSeries({ spanHours = 22, count = 1440, tagPrefix = 's' } = {}) {
  const now = Date.now();
  const spanMs = spanHours * 3600 * 1000;
  const stepMs = Math.max(1, Math.floor(spanMs / Math.max(1, count - 1)));
  const start = formatPb(now - spanMs);
  let index = 0;
  for (const target of TARGETS) {
    await h.series({
      target: target.target,
      count,
      start,
      stepMs,
      failEvery: target.failEvery,
      latencyBase: target.base,
      latencyStep: target.step,
      tag: `${tagPrefix}${index}`,
    });
    index += 1;
  }
  return now;
}

async function seedFull() {
  await h.reset();
  const now = await seedSeries();
  await h.host([{ created: formatPb(now - 1000), ...HOST_ROW }]);
  return now;
}

// ---------------------------------------------------------------------------
// 1. 冷/热缓存读取量 + 旧实现基线
// ---------------------------------------------------------------------------

test('3 目标 × 1440 样本：冷缓存 5 次调用 / 184 行，热缓存 0 次', async () => {
  const now = await seedFull();
  const result = await h.compare(now);

  const cold = result.stats.cold;
  const hot = result.stats.hot;
  const legacy = result.stats.legacy;

  assertColdBudget(cold, '冷缓存');
  assert.equal(cold.sampleRows, 183, '摘要 3 行 + 近期 60×3 行');
  assert.equal(cold.hostRows, 1, '主机快照 1 行');
  assert.equal(cold.rows, 184, '总行数应为 184');
  assert.deepEqual(
    cold.queries.map((q) => `${q.label}:${q.rows}`),
    ['monitor_samples:3', 'monitor_samples:60', 'monitor_samples:60', 'monitor_samples:60', 'monitor_host_samples:1'],
    '读取形状应为 1 次摘要 + 3 次近期 + 1 次主机',
  );

  assert.equal(hot.calls, 0, '热缓存不得访问数据库');
  assert.equal(hot.rows, 0, '热缓存不得读取任何行');
  assert.equal(hot.writeCalls, 0, '热缓存不得写库');

  // 旧实现基线（同一份数据、同一注入时钟）：10 次调用，4503 行样本 + 1 行主机。
  assert.equal(legacy.calls, 10, '旧实现应为每目标 3 次查询 + 1 次主机 = 10 次');
  assert.equal(legacy.sampleRows, 4503, '旧实现应把 3 × (1 + 1440 + 60) 行样本读进 JS');
  assert.equal(legacy.hostRows, 1, '旧实现主机查询 1 行');
  assert.equal(legacy.rows, 4504, '旧实现总读取行数');

  assertSameShape(result.next, result.legacy, 'full/新实现');
  assertSameShape(result.hot, result.legacy, 'full/热缓存');

  emit('cold-hot', {
    coldCalls: cold.calls,
    coldRows: cold.rows,
    coldSampleRows: cold.sampleRows,
    coldHostRows: cold.hostRows,
    hotCalls: hot.calls,
    hotRows: hot.rows,
    legacyCalls: legacy.calls,
    legacyRows: legacy.rows,
    legacySampleRows: legacy.sampleRows,
  });
  assert.equal(result.next.services.length, 3);
  assert.equal(result.next.services[0].recent.length, 60);
  assert.equal(result.next.overall, 'operational');
});

// ---------------------------------------------------------------------------
// 2. 边界场景：无样本 / 部分故障 / 同刻采样 / 24h 边界 / 舍入 / 主机缺失
// ---------------------------------------------------------------------------

test('无样本目标：ok/latency/lastCheck 与摘要均为 null，仍与旧实现逐字段一致', async () => {
  await h.reset();
  const now = Date.now();
  const start = formatPb(now - 3600 * 1000);
  await h.series({ target: 'site_http', count: 120, start, stepMs: 20000, failEvery: 0, latencyBase: 10, latencyStep: 1, tag: 'e1' });
  await h.series({ target: 'pb_self', count: 120, start, stepMs: 20000, failEvery: 5, latencyBase: 20, latencyStep: 1, tag: 'e2' });
  await h.host([{ created: formatPb(now - 500), ...HOST_ROW }]);

  const result = await h.compare(now);
  const gateway = result.next.services[2];
  assert.equal(gateway.key, 'gateway');
  assert.equal(gateway.ok, null);
  assert.equal(gateway.latencyMs, null);
  assert.equal(gateway.lastCheck, null);
  assert.equal(gateway.uptime24h, null);
  assert.equal(gateway.avgLatency24h, null);
  assert.deepEqual(gateway.recent, []);
  assertSameShape(result.next, result.legacy, 'empty-target');

  // 2 个有样本目标：摘要 2 行 + 近期 60×2 + 主机 1 行。
  assertColdBudget(result.stats.cold, 'empty-target');
  assert.equal(result.stats.cold.rows, 123, '无样本场景行数');
});

test('部分故障：最近点 ok=false、24h 可用率 0、overall=outage', async () => {
  await h.reset();
  const now = Date.now();
  const start = formatPb(now - 2 * 3600 * 1000);
  await h.series({ target: 'site_http', count: 200, start, stepMs: 30000, failEvery: 0, latencyBase: 10, latencyStep: 1, tag: 'o1' });
  await h.series({ target: 'pb_self', count: 200, start, stepMs: 30000, failEvery: 1, latencyBase: 30, latencyStep: 1, tag: 'o2' });
  await h.series({ target: 'admin_auth', count: 200, start, stepMs: 30000, failEvery: 13, latencyBase: 50, latencyStep: 2, tag: 'o3' });
  await h.host([{ created: formatPb(now - 500), ...HOST_ROW }]);

  const result = await h.compare(now);
  const api = result.next.services[1];
  assert.equal(api.ok, false);
  assert.equal(api.uptime24h, 0);
  assert.equal(api.avgLatency24h, Math.round((30 + (30 + 199)) / 2), '全部失败样本仍计入平均延迟');
  assert.equal(result.next.overall, 'outage');
  assertSameShape(result.next, result.legacy, 'partial-outage');
  assertColdBudget(result.stats.cold, 'partial-outage');
});

test('同刻采样：最近点取同一行，旧 new 的 ok/latencyMs/lastCheck 完全一致', async () => {
  await h.reset();
  const now = Date.now();
  const start = formatPb(now - 3 * 3600 * 1000);
  await h.series({ target: 'site_http', count: 70, start, stepMs: 60000, failEvery: 0, latencyBase: 10, latencyStep: 1, tag: 't1' });
  await h.series({ target: 'pb_self', count: 70, start, stepMs: 60000, failEvery: 0, latencyBase: 20, latencyStep: 1, tag: 't2' });
  await h.series({ target: 'admin_auth', count: 70, start, stepMs: 60000, failEvery: 0, latencyBase: 30, latencyStep: 1, tag: 't3' });

  // 5 条同刻样本，时间戳晚于序列最新点；最后一行为最新（同 created 时按落库顺序倒序）。
  const tieCreated = formatPb(now - 500);
  await h.rows(
    [101, 102, 103, 104, 105].map((latency, index) => ({
      target: 'site_http',
      created: tieCreated,
      ok: index !== 4,
      latency,
    })),
    'tie',
  );
  await h.host([{ created: formatPb(now - 400), ...HOST_ROW }]);

  const result = await h.compare(now);
  const site = result.next.services[0];
  assert.equal(site.lastCheck, tieCreated, '最近点应为同刻样本的时间戳');
  assert.equal(site.recent.length, 60, '近期点数仍是 60');
  assert.equal(site.recent[site.recent.length - 1].t, tieCreated);
  // 同刻样本的顺序由 SQLite 索引扫描决定；旧/新两条路径必须选中同一行。
  assert.ok([101, 102, 103, 104, 105].includes(site.latencyMs), `最近延迟应来自同刻样本: ${site.latencyMs}`);
  assert.equal(site.latencyMs, result.legacy.services[0].latencyMs, '旧新必须选中同一条同刻样本');
  assert.equal(site.ok, result.legacy.services[0].ok, '旧新必须选中同一条同刻样本');
  assertSameShape(result.next, result.legacy, 'same-timestamp');
  assertColdBudget(result.stats.cold, 'same-timestamp');
});

test('24h 边界：恰好等于 cutoff 的样本计入，早 1ms 的排除', async () => {
  await h.reset();
  const now = Date.parse('2026-11-29T08:00:00.000Z');
  const cutoff = new Date(now - 24 * 3600 * 1000).toISOString().replace('T', ' ');

  for (const target of TARGETS) {
    await h.series({
      target: target.target,
      count: 100,
      created: formatPb(now - 20 * 3600 * 1000),
      failEvery: 0,
      latencyBase: 50,
      latencyStep: 0,
      tag: `b${target.target === 'site_http' ? '1' : target.target === 'pb_self' ? '2' : '3'}`,
    });
  }
  await h.rows(
    [
      { target: 'site_http', created: cutoff, ok: false, latency: 60 },
      { target: 'site_http', created: cutoff.replace('.000Z', '.001Z'), ok: false, latency: 80 },
      { target: 'site_http', created: '2026-11-28 07:59:59.999Z', ok: false, latency: 70 },
    ],
    'bnd',
  );
  await h.host([{ created: formatPb(now - 1000), ...HOST_ROW }]);

  const result = await h.compare(now);
  const site = result.next.services[0];
  // 计入：100 + cutoff(08:00:00.000) + cutoff+1ms；排除：07:59:59.999。
  assert.equal(site.uptime24h, Math.round((100 / 102) * 1000) / 10, '边界行计入后可用率应为 98.0');
  assert.equal(site.uptime24h, 98);
  assert.equal(site.avgLatency24h, Math.round((100 * 50 + 60 + 80) / 102), '边界行计入后平均延迟');
  assertSameShape(result.next, result.legacy, '24h-boundary');
  assertColdBudget(result.stats.cold, '24h-boundary');
});

test('舍入：平均延迟 .5 进位、可用率保留一位小数，与旧实现一致', async () => {
  await h.reset();
  const now = Date.parse('2026-11-29T08:00:00.000Z');
  const created = formatPb(now - 3600 * 1000);

  await h.rows(
    [
      { target: 'site_http', created, ok: true, latency: 10 },
      { target: 'site_http', created, ok: true, latency: 15 },
    ],
    'r1',
  );
  await h.rows(
    [
      { target: 'pb_self', created, ok: true, latency: 10 },
      { target: 'pb_self', created, ok: true, latency: 11 },
      { target: 'pb_self', created, ok: false, latency: 12 },
    ],
    'r2',
  );
  await h.rows(
    [10, 11, 12, 13, 14, 15, 16, 17].map((latency, index) => ({
      target: 'admin_auth',
      created,
      ok: index !== 7,
      latency,
    })),
    'r3',
  );

  const result = await h.compare(now);
  const [site, api, gateway] = result.next.services;
  assert.equal(site.uptime24h, 100);
  assert.equal(site.avgLatency24h, 13, '12.5 应四舍五入为 13');
  assert.equal(api.uptime24h, 66.7, '2/3 应保留一位小数');
  assert.equal(api.avgLatency24h, 11);
  assert.equal(gateway.uptime24h, 87.5);
  assert.equal(gateway.avgLatency24h, 14, '13.5 应四舍五入为 14');
  assertSameShape(result.next, result.legacy, 'rounding');
  assertColdBudget(result.stats.cold, 'rounding');
});

test('小数延迟：SQL 端 CAST AS INTEGER 与 Record.getInt 的截断口径一致', async () => {
  await h.reset();
  const now = Date.parse('2026-11-29T08:00:00.000Z');
  const created = formatPb(now - 3600 * 1000);
  await h.rows(
    [
      { target: 'site_http', created, ok: true, latency: 10 },
      { target: 'site_http', created, ok: true, latency: 12.6 },
      { target: 'site_http', created, ok: true, latency: 15.9 },
    ],
    'dec',
  );

  const result = await h.compare(now);
  const site = result.next.services[0];
  assert.deepEqual(site.recent.map((point) => point.ms), [10, 12, 15], '近期点延迟按 getInt 截断');
  assert.equal(site.avgLatency24h, 12, '截断后 (10+12+15)/3 = 12.33 → 12');
  assertSameShape(result.next, result.legacy, 'decimal-latency');
  assertColdBudget(result.stats.cold, 'decimal-latency');
});

test('摘要查询走 target+created 索引，无全表扫描、无临时排序', async () => {
  await seedFull();
  const details = await h.explain();
  const plan = details.join(' | ');
  assert.ok(
    plan.includes('idx_monitor_samples_target_created'),
    `摘要查询应使用 idx_monitor_samples_target_created，实际计划: ${plan}`,
  );
  assert.equal(plan.includes('SCAN monitor_samples'), false, `摘要查询不得全表扫描: ${plan}`);
  assert.equal(plan.includes('TEMP B-TREE'), false, `摘要查询不应引入临时排序: ${plan}`);
  emit('explain', { plan });
});

test('主机快照缺失：host=null，其余字段不受影响', async () => {
  await h.reset();
  const now = await seedSeries({ spanHours: 6, count: 120, tagPrefix: 'n' });
  const result = await h.compare(now);
  assert.equal(result.next.host, null);
  assertSameShape(result.next, result.legacy, 'no-host');
  assertColdBudget(result.stats.cold, 'no-host');
  assert.equal(result.stats.cold.hostRows, 0);
});

test('主机快照存在：公开字段与旧实现逐字段一致（脱敏口径不变）', async () => {
  const now = await seedFull();
  const result = await h.compare(now);
  assert.deepEqual(Object.keys(result.next.host).sort(), ['at', 'cpuPct', 'diskPct', 'load1', 'memPct', 'rxKbps', 'txKbps']);
  assert.equal(result.next.host.cpuPct, 42.4);
  assert.equal(result.next.host.memPct, 61.2);
  assert.equal(result.next.host.diskPct, 33.3);
  assert.equal(result.next.host.rxKbps, 1234);
  assert.equal(result.next.host.txKbps, 568);
  assert.equal(result.next.host.load1, 0.88);
  assertSameShape(result.next, result.legacy, 'host-present');
});

// ---------------------------------------------------------------------------
// 3. 后台汇总：继续计算 P50/P95
// ---------------------------------------------------------------------------

test('后台汇总：仍返回 24h/7d 的 P50/P95 与最新样本明细', async () => {
  const now = await seedFull();
  const response = await h.adminSummary();
  assert.equal(response.status, 200, `admin summary failed: ${response.status} ${response.text}`);
  const summary = response.json;
  assert.equal(summary.targets.length, 3);

  const count = 1440;
  for (let i = 0; i < TARGETS.length; i++) {
    const meta = TARGETS[i];
    const target = summary.targets[i];
    const latencies = Array.from({ length: count }, (_, n) => meta.base + n * meta.step);
    const failed = meta.failEvery > 0 ? Math.floor(count / meta.failEvery) : 0;
    const okCount = count - failed;
    const expected = {
      total: count,
      okCount,
      uptime: Math.round((okCount / count) * 1000) / 10,
      avgMs: Math.round(latencies.reduce((a, b) => a + b, 0) / count),
      p50Ms: latencies[Math.max(0, Math.ceil(0.5 * count) - 1)],
      p95Ms: latencies[Math.max(0, Math.ceil(0.95 * count) - 1)],
    };
    assert.deepEqual(target.h24, expected, `${meta.target} 24h 聚合`);
    assert.deepEqual(target.d7, expected, `${meta.target} 7d 聚合（样本都在 22h 内）`);
    assert.equal(target.latest.ok, meta.failEvery === 0 || count % meta.failEvery !== 0, `${meta.target} 最新样本 ok`);
    assert.equal(target.latest.statusCode, 200);
    assert.equal(target.latest.error, '');
  }
  assert.equal(summary.now.length > 0, true);
  emit('admin-summary', { now, p50: summary.targets[0].h24.p50Ms, p95: summary.targets[0].h24.p95Ms });
});

// ---------------------------------------------------------------------------
// 4. 生产 HTTP 路由：形状、脱敏、10s 缓存
// ---------------------------------------------------------------------------

test('HTTP 公开状态：与旧实现同形、无内部字段、10s 缓存命中', async () => {
  const now = await seedFull();
  const legacy = (await h.compare(now)).legacy;

  await h.clearCache();
  const cold = await h.publicStatus();
  assert.equal(cold.status, 200, `public status failed: ${cold.status} ${cold.text}`);
  const coldPayload = cold.json;
  assertSameShape({ overall: coldPayload.overall, services: coldPayload.services, host: coldPayload.host },
    { overall: legacy.overall, services: legacy.services, host: legacy.host }, 'http/cold');

  const serviceKeys = ['avgLatency24h', 'key', 'label', 'lastCheck', 'latencyMs', 'ok', 'recent', 'uptime24h'];
  for (const service of coldPayload.services) {
    assert.deepEqual(Object.keys(service).sort(), serviceKeys, '公开服务字段必须保持脱敏口径');
    assert.ok(service.recent.length <= 60, '公开近期点最多 60 个');
  }
  assert.equal(JSON.stringify(coldPayload).includes('"error"'), false, '公开响应不得包含错误详情');
  assert.equal(JSON.stringify(coldPayload).includes('statusCode'), false, '公开响应不得包含状态码明细');
  assert.equal(JSON.stringify(coldPayload).includes('memUsedMb'), false, '公开响应不得包含内存绝对值');
  assert.equal(JSON.stringify(coldPayload).includes('cpuCores'), false, '公开响应不得包含主机规格');

  const hot = await h.publicStatus();
  assert.equal(hot.status, 200);
  assert.equal(hot.json.now, coldPayload.now, '10s 内第二次请求应命中缓存（now 不变）');
  assert.deepEqual(hot.json, coldPayload);

  const coldTimes = [cold.wallMs];
  const hotTimes = [hot.wallMs];
  for (let i = 0; i < 2; i++) {
    await h.clearCache();
    coldTimes.push((await h.publicStatus()).wallMs);
    hotTimes.push((await h.publicStatus()).wallMs);
  }
  emit('http', { coldMedianMs: median(coldTimes), hotMedianMs: median(hotTimes), now: coldPayload.now });
  assert.ok(median(hotTimes) < median(coldTimes), '热缓存请求应快于冷缓存');
});

// ---------------------------------------------------------------------------
// 5. 每分钟采样写入与请求路径隔离
// ---------------------------------------------------------------------------

test('探针正常写入 3 条样本，但不进入公开状态请求的读取/写入统计', async () => {
  const now = await seedFull();
  const before = await h.counts();
  await h.probe();
  const after = await h.counts();
  assert.equal(after.total, before.total + 3, 'runProbes 应写入 3 条样本（3 个目标各 1 条）');
  assert.equal(after.hosts, before.hosts, '探针不写主机样本');

  const result = await h.compare(now);
  assertColdBudget(result.stats.cold, 'after-probe');
  assert.equal(result.stats.cold.writeCalls, 0, '公开状态请求自身零写入');
  assert.equal(result.stats.cold.rows, 184, '探针写入不改变请求读取行数上限');
  assertSameShape(result.next, result.legacy, 'after-probe');

  // 最新点来自探针样本（探针里 site_http / admin_auth 指向不可达地址，pb_self 正常）。
  assert.equal(result.next.services[0].ok, false, 'site_http 探针失败');
  assert.equal(result.next.services[1].ok, true, 'pb_self 探针成功');
  emit('probe', { before: before.total, after: after.total });
});

// ---------------------------------------------------------------------------
// 6. 冷/热/旧实现分时
// ---------------------------------------------------------------------------

test('分时：冷缓存显著快于旧实现，热缓存不访问数据库', async () => {
  const now = await seedFull();

  const coldSamples = [];
  for (let i = 0; i < 5; i++) {
    const run = await h.bench({ mode: 'cold', iterations: 15, now });
    coldSamples.push(run.ms / run.iterations);
  }
  const hotSamples = [];
  for (let i = 0; i < 5; i++) {
    const run = await h.bench({ mode: 'hot', iterations: 500, now });
    hotSamples.push(run.ms / run.iterations);
  }
  const legacySamples = [];
  for (let i = 0; i < 3; i++) {
    const run = await h.bench({ mode: 'legacy', iterations: 5, now });
    legacySamples.push(run.ms / run.iterations);
  }

  const coldMs = median(coldSamples);
  const hotMs = median(hotSamples);
  const legacyMs = median(legacySamples);

  emit('bench', {
    coldMedianMs: Number(coldMs.toFixed(4)),
    coldSamplesMs: coldSamples.map((v) => Number(v.toFixed(4))),
    hotMedianMs: Number(hotMs.toFixed(6)),
    hotSamplesMs: hotSamples.map((v) => Number(v.toFixed(6))),
    legacyMedianMs: Number(legacyMs.toFixed(4)),
    legacySamplesMs: legacySamples.map((v) => Number(v.toFixed(4))),
    speedupVsLegacy: legacyMs > 0 ? Number((legacyMs / coldMs).toFixed(2)) : null,
  });

  assert.ok(coldMs > 0, '冷缓存耗时应可测量');
  assert.ok(hotMs < coldMs, `热缓存(${hotMs}ms) 应快于冷缓存(${coldMs}ms)`);
  assert.ok(coldMs < legacyMs, `冷缓存(${coldMs}ms) 应快于旧实现(${legacyMs}ms)`);
});
