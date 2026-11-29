#!/usr/bin/env node
// Task 13 真实 PocketBase 0.22.48 驱动：统计排行「一次聚合 + 按需总数」与
// 「按需文章标签」的契约 + 10 万条合成访问的规模/时序对照。
//
// 用途：
//   node scripts/test-analytics-ranking-local.mjs                     # 契约 + 规模
//   node scripts/test-analytics-ranking-local.mjs --keep              # 保留临时运行根
//   node scripts/test-analytics-ranking-local.mjs --query-js=<file>   # 用指定实现跑（RED 对照）
//   node scripts/test-analytics-ranking-local.mjs --pb=<binary>       # 指定 PocketBase 可执行文件
//
// 与 scripts/test-analytics-local.mjs 的分工：本驱动只跑 Task 13 的关注点
// （排行 SQL 形状 / 分页 total / 同分排序 / 按需标签 / 空榜单 / 大导出分块 /
// 原始・汇总・混合一致性 / 10 万行规模），Task 2/3/4 的全量矩阵仍由
// test-analytics-local.mjs 覆盖，两个驱动互不替代。
//
// 隔离约定（复用 test-analytics-local.mjs 的模式）：
//   - 只在本地回环端口、仓库 tmp/ 下的随机临时目录运行（tmp/ 已 gitignored）；
//   - 复制生产 pb_hooks/ 与 pb_migrations/，再只放入两个测试夹具；
//   - 全新数据目录先以空迁移目录引导一次，否则 001 迁移会报 no such table: _collections；
//   - 每次运行都在 finally 中终止 PocketBase；--keep 保留临时目录用于排错。
//
// 期望值来源：夹具 `analytics_api_fixture.pb.js` 的确定性种子 + 夹具自带的独立
// SQL 预言机；绝不调用被测接口反推期望值。

import { spawn, spawnSync } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const PB_VERSION = '0.22.48';
const PB_DIR = path.join(REPO, 'tmp', `pocketbase-v${PB_VERSION}`);
const RUN_ROOT = path.join(REPO, 'tmp');

const FIXTURES = [
  { source: path.join(REPO, 'tests', 'frontend-backend', 'analytics_api_fixture.pb.js'), target: 'analytics_api_fixture.pb.js' },
  { source: path.join(REPO, 'tests', 'frontend-backend', 'analytics_ranking_fixture.pb.js'), target: 'analytics_ranking_fixture.pb.js' },
];

const API_UA = 'AnalyticsApiUA/1.0';
// 默认规模：10 万条合成访问（计划第 13 项），可通过 --visits 调小做快速回归。
const DEFAULT_VISITS = 100000;
const SCALE_PATH_KEYS = 200;
const SCALE_DAYS = 28;
const SCALE_POSTS = 250;
const SCALE_POST_VIEWS_PER_POST = 6;
const TIE_COUNT = 5;
const PERF_RUNS = 15;
const BENCH_RUNS = 15;

function arg(name, fallback) {
  const eq = process.argv.find((v) => v.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const KEEP = Boolean(arg('keep', false));
const PB_OVERRIDE = arg('pb', null);
const QUERY_JS_OVERRIDE = arg('query-js', null);
const VISITS = Number(arg('visits', DEFAULT_VISITS));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

const results = [];
function check(label, condition, detail) {
  const ok = Boolean(condition);
  results.push({ label, ok, detail });
  const suffix = detail === undefined || detail === '' ? '' : ` :: ${detail}`;
  log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${suffix}`);
  return ok;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function brief(res) {
  if (!res) return '(no response)';
  const body = res.body || {};
  const code = body.code || (body.data && body.data.code) || '';
  return `${res.status}${body.message ? ' ' + String(body.message).slice(0, 160) : ''}${code ? ' code=' + code : ''}${body.detail ? ' detail=' + String(body.detail).slice(0, 200) : ''}`;
}

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function round(value, digits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------- PocketBase 获取

function assetName() {
  const platforms = { linux: 'linux', darwin: 'darwin', win32: 'windows' };
  const arches = { x64: 'amd64', arm64: 'arm64', ia32: '386' };
  const platform = platforms[process.platform];
  const arch = arches[process.arch];
  assert(platform, `unsupported platform for PocketBase release: ${process.platform}`);
  assert(arch, `unsupported architecture for PocketBase release: ${process.arch}`);
  return `pocketbase_${PB_VERSION}_${platform}_${arch}.zip`;
}

function binaryPath() {
  return path.join(PB_DIR, process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase');
}

function versionOf(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (result.error) return { ok: false, output: String(result.error.message || result.error) };
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  return { ok: result.status === 0, output, status: result.status };
}

// 纯 Node zip 解压（store/deflate），不依赖 unzip。
async function extractZip(buffer, destination) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('download is not a valid zip archive (no end-of-central-directory record)');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralDirOffset = buffer.readUInt32LE(eocd + 16);
  let cursor = centralDirOffset;
  let extracted = 0;

  for (let i = 0; i < entryCount; i++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error(`corrupt zip central directory at entry ${i}`);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (!name || name.endsWith('/')) continue;
    const target = path.resolve(destination, name);
    assert(target.startsWith(destination + path.sep), `zip entry escapes destination: ${name}`);
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`corrupt zip local header for ${name}`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) data = compressed;
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
    extracted += 1;
  }

  assert(extracted > 0, 'zip archive did not contain any files');
}

async function ensurePocketBase() {
  const bin = PB_OVERRIDE ? path.resolve(String(PB_OVERRIDE)) : binaryPath();

  if (!PB_OVERRIDE) {
    await mkdir(PB_DIR, { recursive: true });
    let existing = null;
    try { existing = await stat(bin); } catch { existing = null; }
    if (existing) {
      if (process.platform !== 'win32') await chmod(bin, 0o755);
      const version = versionOf(bin);
      if (version.ok && version.output.includes(` ${PB_VERSION}`)) {
        log(`PocketBase: ${PB_VERSION} (reused ${path.relative(REPO, bin)})`);
        return bin;
      }
      log(`cached PocketBase binary is not ${PB_VERSION} (${version.output || 'unreadable'}); re-downloading`);
      await rm(bin, { force: true });
    }

    const asset = assetName();
    const url = `https://github.com/pocketbase/pocketbase/releases/download/v${PB_VERSION}/${asset}`;
    log(`PocketBase: downloading ${url}`);
    let buffer;
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`PocketBase download failed: HTTP ${response.status} for ${url}`);
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw new Error(`PocketBase download failed for ${url}: ${error && error.message ? error.message : error}`);
    }
    assert(buffer.length > 1_000_000, `PocketBase download looks truncated (${buffer.length} bytes)`);
    const zipPath = path.join(PB_DIR, `${asset}.part`);
    await writeFile(zipPath, buffer);
    try {
      await extractZip(buffer, PB_DIR);
    } finally {
      await rm(zipPath, { force: true });
    }
    if (process.platform !== 'win32') await chmod(bin, 0o755);
  }

  const version = versionOf(bin);
  assert(version.ok, `PocketBase binary is not runnable: ${bin}\n${version.output}`);
  assert(
    version.output.includes(` ${PB_VERSION}`),
    `PocketBase version mismatch: expected ${PB_VERSION}, got "${version.output}"`,
  );
  log(`PocketBase: ${PB_VERSION} (${PB_OVERRIDE ? bin : path.relative(REPO, bin)})`);
  return bin;
}

// ---------------------------------------------------------------- 本地运行环境

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function copyTree(src, dest) {
  await mkdir(dest, { recursive: true });
  for (const entry of await readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else await writeFile(to, await readFile(from));
  }
}

async function http(base, method, urlPath, { body, headers = {}, timeoutMs = 180000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base + urlPath, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON response */ }
    const dataLines = text.split(/\r?\n/).filter((line) => /^(country|path|post|device|referrer|region),/.test(line));
    return {
      status: response.status,
      body: json,
      text: text.slice(0, 800),
      rawText: text.length > 8 * 1024 * 1024 ? text.slice(0, 8 * 1024 * 1024) : text,
      csvDataLines: dataLines,
      headers: response.headers,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function request(pb, method, urlPath, opts = {}) {
  try {
    return await http(pb.base, method, urlPath, opts);
  } catch (error) {
    return {
      status: 0,
      body: null,
      text: '',
      transportError: String((error && error.message) || error),
    };
  }
}

class PocketBase {
  constructor(bin, root, port) {
    this.bin = bin;
    this.root = root;
    this.port = port;
    this.base = `http://127.0.0.1:${port}`;
    this.child = null;
    this.logFile = path.join(root, 'pocketbase.log');
  }

  dataDir() { return path.join(this.root, 'pb_data'); }
  hooksDir() { return path.join(this.root, 'pb_hooks'); }
  migrationsDir() { return path.join(this.root, 'pb_migrations'); }

  async start() {
    await mkdir(this.dataDir(), { recursive: true });
    const fd = openSync(this.logFile, 'a');
    this.child = spawn(this.bin, [
      'serve',
      `--dir=${this.dataDir()}`,
      `--hooksDir=${this.hooksDir()}`,
      `--migrationsDir=${this.migrationsDir()}`,
      `--http=127.0.0.1:${this.port}`,
      '--automigrate=false',
    ], {
      cwd: this.root,
      env: {
        ...process.env,
        // 仅本地测试 secret；永远不匹配生产。
        PB_ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000000',
        MAIL_HASH_SECRET: 'local-test-mail-hash-secret-000000000000',
        MAIL_INTERNAL_SECRET: 'local-test-mail-internal-secret-000000',
        MAIL_ARCHIVE_HMAC_SECRET: 'local-test-mail-archive-secret-0000000',
        ADMIN_AUTH_INTERNAL_SECRET: 'local-test-admin-internal-secret-000000',
        ADMIN_AUTH_HASH_SECRET: 'local-test-admin-hash-secret-0000000000',
        ADMIN_AUTH_RP_ID: 'localhost',
        ADMIN_AUTH_ORIGIN: `http://127.0.0.1:${this.port}`,
        MAIL_GATEWAY_ENABLED: 'false',
        MAIL_ACCOUNT_ENABLED: 'false',
        MAIL_OTP_ENABLED: 'false',
        MAIL_ARCHIVE_API_ENABLED: 'false',
        PUBLIC_SITE_URL: `http://127.0.0.1:${this.port}`,
        PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${this.port}`,
        BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${this.port}`,
        // 固定 TZ=UTC：日界一律由应用层的固定 +08:00 决定，进程时区不得参与。
        TZ: 'UTC',
      },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    closeSync(fd);

    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) {
        throw new Error(`PocketBase exited early with code ${this.child.exitCode}\n${await this.tailLog()}`);
      }
      try {
        const health = await http(this.base, 'GET', '/api/health', { timeoutMs: 1500 });
        if (health.status === 200) return health;
      } catch { /* not ready yet */ }
      await sleep(150);
    }
    throw new Error(`PocketBase did not become healthy within 90s\n${await this.tailLog()}`);
  }

  async tailLog(lines = 140) {
    try {
      const content = await readFile(this.logFile, 'utf8');
      return content.split('\n').slice(-lines).join('\n');
    } catch {
      return '(no pocketbase log)';
    }
  }

  async fatalExcerpt(maxLines = 60) {
    let content = '';
    try {
      content = await readFile(this.logFile, 'utf8');
    } catch {
      return '';
    }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (/fatal error:|goroutine stack exceeds|runtime: out of memory|signal: (aborted|bus error)/i.test(lines[i])) {
        return lines.slice(i, i + maxLines).join('\n');
      }
    }
    return '';
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && child.exitCode === null) await sleep(100);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      await sleep(200);
    }
  }
}

// ---------------------------------------------------------------- 套件

function apiCall(pb, pathAndQuery, options = {}) {
  const headers = { 'User-Agent': API_UA, ...(options.headers || {}) };
  if (options.token) headers.Authorization = options.token;
  if (options.stepUp) {
    headers['X-Admin-Step-Up'] = options.stepUp.credential;
    headers['X-Admin-Session'] = options.stepUp.clientSession;
    headers['X-Browser-Fingerprint'] = options.stepUp.fingerprint;
    headers['X-Auth-Client-Time'] = new Date().toISOString();
    headers['X-Requested-With'] = 'XMLHttpRequest';
  }
  return request(pb, 'GET', pathAndQuery, { headers });
}

function apiJson(res, label) {
  assert(res && res.status === 200, `${label} returned ${brief(res)}`);
  assert(res.body && typeof res.body === 'object', `${label} did not return a JSON object`);
  return res.body;
}

async function rankingStats(pb) {
  return apiJson(await request(pb, 'GET', '/api/test/analytics-ranking/stats'), 'ranking stats');
}

async function resetStats(pb) {
  return apiJson(await request(pb, 'POST', '/api/test/analytics-ranking/reset-stats'), 'reset ranking stats');
}

async function resetCaches(pb) {
  return apiJson(await request(pb, 'POST', '/api/test/analytics-ranking/reset-caches'), 'reset ranking caches');
}

async function rankingProbe(pb, params) {
  const query = new URLSearchParams(params).toString();
  const body = apiJson(await request(pb, 'GET', `/api/test/analytics-ranking/ranking?${query}`), `ranking probe ${query}`);
  assert(body.ok === true, `ranking probe ${query} returned ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

function findItem(items, key) {
  for (const item of items || []) {
    if (String(item.key) === String(key)) return item;
  }
  return null;
}

function keysOf(items) {
  return (items || []).map((item) => String(item.key));
}

async function runRankingFlow(pb) {
  log('\n[ranking] fixture setup (deterministic seed + real backfill)');
  const setup = apiJson(await request(pb, 'POST', '/api/test/analytics-api/setup'), 'analytics api fixture setup');
  assert(setup.ok === true, 'analytics api fixture setup did not return ok=true');
  const seed = setup;
  const posts = seed.posts || {};
  const auth = seed.auth || {};
  const expected = seed.expected || {};
  const today = seed.today;
  const yesterday = seed.yesterday;
  const d10 = seed.d10;
  const d89 = seed.d89;
  const d150 = seed.d150;
  const d29 = (() => {
    const parts = today.split('-').map(Number);
    const shifted = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]) - 29 * 86400000);
    const pad = (value) => (value < 10 ? `0${value}` : String(value));
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
  })();
  const binding = seed.binding || {};
  const stepUp = {
    credential: (auth.stepUp || {}).admin,
    clientSession: binding.clientSession,
    fingerprint: binding.fingerprint,
  };
  const admin = { token: auth.admin, stepUp };
  log(`  today=${today} d10=${d10} d29=${d29} d89=${d89} d150=${d150}`);

  // ---------------------------------------------------------------- A 总览
  log('\n[A] overview ranks without a pagination total');
  await resetCaches(pb);
  await resetStats(pb);
  const overview = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', admin), '30d admin overview');
  const overviewStats = await rankingStats(pb);
  log(`  stats=${JSON.stringify(overviewStats)}`);
  check(
    'overview never aggregates a pagination total',
    overviewStats.rankingTotals === 0,
    `rankingTotals=${overviewStats.rankingTotals}`,
  );
  check(
    'overview aggregations are bounded by the mixed-daily sources (no extra total pass)',
    overviewStats.rankingPages >= overviewStats.rankingCalls
      && overviewStats.rankingPages <= overviewStats.rankingCalls * 2,
    `calls=${overviewStats.rankingCalls} pages=${overviewStats.rankingPages}`,
  );
  check(
    'overview ranks country + post + referrer + device (admin scope)',
    overviewStats.rankingCalls === 4,
    `calls=${overviewStats.rankingCalls}`,
  );
  check(
    'overview reads labels only for the ranked post ids',
    overviewStats.postLabelQueries >= 1 && overviewStats.postLabelRows <= 10,
    `queries=${overviewStats.postLabelQueries} rows=${overviewStats.postLabelRows}`,
  );
  check(
    'overview metrics stay on the frozen seed',
    overview.metrics.pageViews === expected.range30d.pageViews,
    `pageViews=${overview.metrics.pageViews}`,
  );

  // ---------------------------------------------------------------- B 下钻首页/末页
  log('\n[B] drilldown first/last page: one aggregation, exact total');
  await resetStats(pb);
  const page1 = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=1&limit=2', admin),
    'drilldown page 1',
  );
  const page1Stats = await rankingStats(pb);
  log(`  page1 keys=${JSON.stringify(keysOf(page1.items))} total=${page1.pagination.total}`);
  check(
    'drilldown first page does not run a total aggregation',
    page1Stats.rankingTotals === 0,
    `rankingTotals=${page1Stats.rankingTotals}`,
  );
  check(
    'drilldown first page aggregates once',
    page1Stats.rankingCalls === page1Stats.rankingPages,
    `calls=${page1Stats.rankingCalls} pages=${page1Stats.rankingPages}`,
  );
  check(
    'drilldown first page keys + total',
    JSON.stringify(keysOf(page1.items)) === JSON.stringify(['CN', 'US'])
      && page1.pagination.total === expected.drilldown30d.country.total
      && page1.pagination.totalPages === 2,
    `keys=${JSON.stringify(keysOf(page1.items))} pagination=${JSON.stringify(page1.pagination)}`,
  );

  await resetStats(pb);
  const page2 = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=2&limit=2', admin),
    'drilldown page 2 (last page)',
  );
  const page2Stats = await rankingStats(pb);
  check(
    'drilldown last page keys + exact total',
    JSON.stringify(keysOf(page2.items)) === JSON.stringify(['unknown', 'DE'])
      && page2.pagination.total === expected.drilldown30d.country.total,
    `keys=${JSON.stringify(keysOf(page2.items))} total=${page2.pagination.total}`,
  );
  check(
    'drilldown last page still aggregates once',
    page2Stats.rankingTotals === 0 && page2Stats.rankingPages === page2Stats.rankingCalls,
    `totals=${page2Stats.rankingTotals} pages=${page2Stats.rankingPages}`,
  );

  await resetStats(pb);
  const beyond = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=99&limit=2', admin),
    'drilldown page 99 (beyond)',
  );
  const beyondStats = await rankingStats(pb);
  check(
    'out-of-range page is empty but keeps the exact total',
    beyond.items.length === 0
      && beyond.pagination.total === expected.drilldown30d.country.total
      && beyond.pagination.totalPages === 2,
    `items=${beyond.items.length} pagination=${JSON.stringify(beyond.pagination)}`,
  );
  check(
    'out-of-range page runs exactly one fallback COUNT (only the drilldown ranking)',
    beyondStats.rankingTotals === 1,
    `rankingTotals=${beyondStats.rankingTotals}`,
  );

  await resetStats(pb);
  const offsetEmpty = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=3&limit=2', admin),
    'drilldown page 3 (offset === total)',
  );
  const offsetStats = await rankingStats(pb);
  check(
    'offset === total returns an empty page with the exact total',
    offsetEmpty.items.length === 0
      && offsetEmpty.pagination.total === expected.drilldown30d.country.total
      && offsetStats.rankingTotals === 1,
    `items=${offsetEmpty.items.length} total=${offsetEmpty.pagination.total} fallback=${offsetStats.rankingTotals}`,
  );

  // ---------------------------------------------------------------- C 空榜单
  log('\n[C] empty ranking: exact zero total, no label read');
  await resetCaches(pb);
  await resetStats(pb);
  const empty = apiJson(
    await apiCall(
      pb,
      '/api/analytics/drilldown?range=30d&dimension=post&referrerOrigin=' + encodeURIComponent('https://never.example'),
      admin,
    ),
    'empty ranking',
  );
  const emptyStats = await rankingStats(pb);
  check(
    'empty ranking returns an empty page with total 0',
    empty.items.length === 0 && empty.pagination.total === 0 && empty.pagination.totalPages === 0,
    `items=${empty.items.length} pagination=${JSON.stringify(empty.pagination)}`,
  );
  check(
    'empty ranking reads no post labels',
    emptyStats.postLabelQueries === 0,
    `postLabelQueries=${emptyStats.postLabelQueries}`,
  );
  check(
    'empty ranking never aggregates a total',
    emptyStats.rankingTotals === 0,
    `rankingTotals=${emptyStats.rankingTotals}`,
  );

  // ---------------------------------------------------------------- D 标签一致
  log('\n[D] mixed (rollup + raw) top posts and raw post ranking agree');
  await resetCaches(pb);
  await resetStats(pb);
  const overview30 = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', admin), '30d admin overview (labels)');
  const postDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&limit=100', admin),
    '30d post drilldown (labels)',
  );
  const labelStats = await rankingStats(pb);
  log(`  label stats=${JSON.stringify(labelStats)}`);
  const p1Top = findItem(overview30.topPosts, posts.p1);
  const p1Drill = findItem(postDrill.items, posts.p1);
  check(
    'mixed top post keeps the raw ranking total and label',
    p1Top && p1Drill
      && p1Top.views === p1Drill.views
      && p1Top.views === expected.range30d.topPostViews
      && p1Top.title === 'Fixture One'
      && p1Top.slug === 'api-fixture-one'
      && p1Drill.label === 'Fixture One',
    `top=${JSON.stringify(p1Top)} drill=${JSON.stringify(p1Drill && { key: p1Drill.key, label: p1Drill.label, views: p1Drill.views })}`,
  );
  check(
    'mixed top posts and raw post ranking agree row by row',
    (overview30.topPosts || []).every((row) => {
      const drill = findItem(postDrill.items, row.key);
      return drill && drill.views === row.views && drill.label === row.title;
    }),
    `topPosts=${JSON.stringify((overview30.topPosts || []).map((row) => [row.key, row.views]))}`,
  );
  const unavailableRow = findItem(postDrill.items, 'unavailable');
  const archivedId = posts.p4;
  check(
    'archived post stays in the unavailable bucket and never leaks its title',
    unavailableRow
      && unavailableRow.label === posts.unavailableLabel
      && JSON.stringify(overview30).indexOf('Fixture Archived') === -1
      && JSON.stringify(postDrill).indexOf('Fixture Archived') === -1
      && !findItem(overview30.topPosts, archivedId),
    `unavailable=${JSON.stringify(unavailableRow)}`,
  );
  check(
    'a second drilldown reuses the per-key label cache (no whole-site read)',
    labelStats.postLabelQueries >= 1 && labelStats.postLabelRows <= 150,
    `queries=${labelStats.postLabelQueries} rows=${labelStats.postLabelRows}`,
  );
  await resetStats(pb);
  const postDrillAgain = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&limit=100', admin),
    '30d post drilldown (cached labels)',
  );
  const cachedStats = await rankingStats(pb);
  check(
    'overlapping ranked ids are not read twice within the TTL',
    cachedStats.postLabelQueries === 0 && cachedStats.postLabelRows === 0,
    `queries=${cachedStats.postLabelQueries} rows=${cachedStats.postLabelRows}`,
  );
  check(
    'cached labels stay identical',
    JSON.stringify(keysOf(postDrillAgain.items)) === JSON.stringify(keysOf(postDrill.items))
      && JSON.stringify(postDrillAgain.items.map((row) => row.label)) === JSON.stringify(postDrill.items.map((row) => row.label)),
    'label list changed between two identical drilldowns',
  );

  // ---------------------------------------------------------------- E 同分排序/分页
  log('\n[E] tie ordering, stable pagination, export');
  const ties = apiJson(
    await request(pb, 'POST', `/api/test/analytics-ranking/seed-ties?day=${encodeURIComponent(d10)}&count=${TIE_COUNT}`),
    'seed tie paths',
  );
  assert(ties.inserted === TIE_COUNT, `tie seed inserted ${ties.inserted} rows, expected ${TIE_COUNT}`);
  const tieKeys = ties.keys;
  await resetCaches(pb);
  const expectedPathKeys = ['/about'].concat(tieKeys, ['/x', '/y']);
  const expectedPathTotal = expectedPathKeys.length;
  const seen = [];
  let pageTotalsOk = true;
  for (let page = 1; page <= 5; page++) {
    await resetStats(pb);
    const body = apiJson(
      await apiCall(pb, `/api/analytics/drilldown?range=30d&dimension=path&limit=2&page=${page}`, admin),
      `path drilldown page ${page}`,
    );
    const stats = await rankingStats(pb);
    if (body.pagination.total !== expectedPathTotal || body.pagination.totalPages !== 4) pageTotalsOk = false;
    if (page < 5 && stats.rankingTotals !== 0) pageTotalsOk = false;
    if (page === 5 && (stats.rankingTotals !== 1 || body.items.length !== 0 || body.pagination.total !== expectedPathTotal)) {
      pageTotalsOk = false;
    }
    for (const key of keysOf(body.items)) seen.push(key);
  }
  check(
    'same-view keys sort by key ASC and pages partition the ranking exactly',
    JSON.stringify(seen) === JSON.stringify(expectedPathKeys),
    `seen=${JSON.stringify(seen)} expected=${JSON.stringify(expectedPathKeys)}`,
  );
  check(
    'every in-range page keeps the exact total and a single aggregation',
    pageTotalsOk,
    `total=${expectedPathTotal} pages=4`,
  );
  const tieRow = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=path&limit=100', admin),
    'path drilldown (ties)',
  );
  const tieItems = tieRow.items.filter((row) => tieKeys.includes(row.key));
  check(
    'tie rows keep one view and one visitor-day each',
    tieItems.length === TIE_COUNT && tieItems.every((row) => row.views === 1 && row.visitorDays === 1),
    `rows=${JSON.stringify(tieItems)}`,
  );

  await resetCaches(pb);
  const pathExport = await apiCall(pb, '/api/analytics/export?range=30d&dimension=path', admin);
  check('path export returns 200', pathExport.status === 200, brief(pathExport));
  const exportedRows = Number(pathExport.headers.get('x-exported-rows'));
  const exportedKeys = pathExport.csvDataLines.map((line) => line.split(',')[1]);
  check(
    'export writes every ranked key once in the same stable order',
    exportedRows === expectedPathTotal
      && JSON.stringify(exportedKeys) === JSON.stringify(expectedPathKeys),
    `rows=${exportedRows} keys=${JSON.stringify(exportedKeys)}`,
  );
  check(
    'export path labels equal the keys (no post table read for a path export)',
    pathExport.csvDataLines.every((line) => {
      const cells = line.split(',');
      return cells[1] === cells[2];
    }),
    pathExport.csvDataLines.slice(0, 2).join(' | '),
  );

  // ---------------------------------------------------------------- F 大导出分块
  log('\n[F] large post export resolves labels in bounded batches');
  const seededPosts = apiJson(
    await request(pb, 'POST', `/api/test/analytics-ranking/seed-posts?count=${SCALE_POSTS}`),
    'seed scale posts',
  );
  assert(seededPosts.created === SCALE_POSTS, `seeded ${seededPosts.created} posts, expected ${SCALE_POSTS}`);
  const seededPostViews = apiJson(
    await request(
      pb,
      'POST',
      `/api/test/analytics-ranking/seed-post-views?posts=${SCALE_POSTS}&perPost=${SCALE_POST_VIEWS_PER_POST}&days=7&day=${encodeURIComponent(today)}`,
    ),
    'seed scale post views',
  );
  assert(
    seededPostViews.inserted === SCALE_POSTS * SCALE_POST_VIEWS_PER_POST,
    `seeded ${seededPostViews.inserted} post views, expected ${SCALE_POSTS * SCALE_POST_VIEWS_PER_POST}`,
  );

  await resetCaches(pb);
  await resetStats(pb);
  const postExport = await apiCall(pb, '/api/analytics/export?range=30d&dimension=post', admin);
  check('large post export returns 200', postExport.status === 200, brief(postExport));
  const postExportStats = await rankingStats(pb);
  const expectedPublished = SCALE_POSTS + 3; // 250 scale + p1/p2/p3
  const expectedBatches = Math.ceil(expectedPublished / 200);
  log(`  stats=${JSON.stringify(postExportStats)} rows=${postExport.headers.get('x-exported-rows')}`);
  check(
    'label reads are chunked into POST_LABEL_BATCH_SIZE batches',
    postExportStats.postLabelQueries === expectedBatches,
    `queries=${postExportStats.postLabelQueries} expected=${expectedBatches}`,
  );
  check(
    'large export resolves exactly the ranked published ids',
    postExportStats.postLabelRows === expectedPublished,
    `rows=${postExportStats.postLabelRows} expected=${expectedPublished}`,
  );
  const scaleLabels = postExport.csvDataLines
    .map((line) => line.split(','))
    .filter((cells) => /^Scale Post \d+$/.test(cells[2] || ''));
  const uniqueScaleLabels = new Set(scaleLabels.map((cells) => cells[2]));
  check(
    'every scale post keeps its own title in the export',
    uniqueScaleLabels.size === SCALE_POSTS && scaleLabels.length === SCALE_POSTS,
    `labels=${uniqueScaleLabels.size} rows=${scaleLabels.length}`,
  );
  check(
    'the export never leaks the archived title',
    String(postExport.rawText || '').indexOf('Fixture Archived') === -1,
    'archived title leaked',
  );

  // ---------------------------------------------------------------- G 国家/设备维度
  log('\n[G] country/device dimensions never load the whole posts table');
  await resetCaches(pb);
  await resetStats(pb);
  const countryDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&limit=100', admin),
    'country drilldown with 250 published posts',
  );
  const countryStats = await rankingStats(pb);
  check(
    'country drilldown reads at most the top-post labels',
    countryDrill.items.length > 0
      && countryStats.postLabelQueries === 1
      && countryStats.postLabelRows <= 10
      && countryStats.postLabelRows < expectedPublished,
    `items=${countryDrill.items.length} queries=${countryStats.postLabelQueries} rows=${countryStats.postLabelRows} published=${expectedPublished}`,
  );

  await resetCaches(pb);
  await resetStats(pb);
  const deviceDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=device&limit=100', admin),
    'device drilldown with 250 published posts',
  );
  const deviceStats = await rankingStats(pb);
  check(
    'device drilldown reads at most the top-post labels',
    deviceDrill.items.length > 0
      && deviceStats.postLabelQueries === 1
      && deviceStats.postLabelRows <= 10
      && deviceStats.postLabelRows < expectedPublished,
    `items=${deviceDrill.items.length} queries=${deviceStats.postLabelQueries} rows=${deviceStats.postLabelRows}`,
  );

  // ---------------------------------------------------------------- H 原始/汇总预言机
  log('\n[H] raw/rollup ranking pages match the independent SQL oracle');
  const rawProbes = [
    { label: 'raw path page 1', params: { source: 'raw', dimension: 'path', fromDay: d29, toDay: today, limit: 2, offset: 0 } },
    { label: 'raw path last page', params: { source: 'raw', dimension: 'path', fromDay: d29, toDay: today, limit: 2, offset: expectedPathTotal - 2 } },
    { label: 'raw path beyond', params: { source: 'raw', dimension: 'path', fromDay: d29, toDay: today, limit: 2, offset: expectedPathTotal + 10 } },
    { label: 'raw country page 1', params: { source: 'raw', dimension: 'country', fromDay: d29, toDay: today, limit: 2, offset: 0 } },
    { label: 'raw country beyond', params: { source: 'raw', dimension: 'country', fromDay: d29, toDay: today, limit: 2, offset: 50 } },
    { label: 'raw device page 1', params: { source: 'raw', dimension: 'device', fromDay: d29, toDay: today, limit: 3, offset: 0 } },
    { label: 'rollup path page 1', params: { source: 'rollup', dimension: 'path', fromDay: d150, toDay: yesterday, limit: 2, offset: 0 } },
    { label: 'rollup path last page', params: { source: 'rollup', dimension: 'path', fromDay: d150, toDay: yesterday, limit: 2, offset: 2 } },
    { label: 'rollup path beyond', params: { source: 'rollup', dimension: 'path', fromDay: d150, toDay: yesterday, limit: 2, offset: 99 } },
    { label: 'rollup post page 1', params: { source: 'rollup', dimension: 'post', fromDay: d150, toDay: yesterday, limit: 1, offset: 0 } },
  ];
  for (const probe of rawProbes) {
    // 单项失败不影响其它探针：RED 阶段（没有 _rawRanking 探针）也能看到后续结论。
    try {
      await resetStats(pb);
      const body = await rankingProbe(pb, probe.params);
      const stats = await rankingStats(pb);
      const outOfRange = body.module.items.length === 0 && Number(probe.params.offset) > 0;
      check(
        `${probe.label}: rows + exact total match independent SQL`,
        body.match.equal === true
          && body.module.total === body.oracle.total
          && stats.rankingPages === 1
          && stats.rankingTotals === (outOfRange ? 1 : 0),
        `module=${JSON.stringify(body.module)} oracleTotal=${body.oracle.total} pages=${stats.rankingPages} totals=${stats.rankingTotals}`,
      );
      if (probe.label === 'raw device page 1') {
        check(
          'raw device page keeps per-day deduplicated visitorDays',
          body.module.items.every((row) => Number(row.visitorDays) > 0 && Number(row.visitorDays) <= Number(row.views)),
          JSON.stringify(body.module.items),
        );
      }
    } catch (error) {
      check(`${probe.label}: ranking probe`, false, String((error && error.message) || error));
    }
  }

  // ---------------------------------------------------------------- I 10 万行规模
  log(`\n[I] scale: ${VISITS} synthetic visits`);
  const scale = apiJson(
    await request(
      pb,
      'POST',
      `/api/test/analytics-ranking/seed-views?count=${VISITS}&days=${SCALE_DAYS}&paths=${SCALE_PATH_KEYS}`,
    ),
    'seed synthetic visits',
  );
  log(`  inserted=${scale.inserted} paths=${scale.pathKeys} from=${scale.fromDay} to=${scale.toDay}`);
  check(
    `seeded ${VISITS} synthetic visits inside the 30d raw window`,
    scale.inserted === VISITS && scale.pathKeys === SCALE_PATH_KEYS,
    `inserted=${scale.inserted}`,
  );

  const httpSamples = [];
  const httpPaths = [];
  for (let i = 0; i < PERF_RUNS; i++) {
    await resetCaches(pb);
    const started = Date.now();
    const res = await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=path&page=1&limit=100', admin);
    const elapsed = Date.now() - started;
    assert(res.status === 200, `scaled drilldown #${i + 1} returned ${brief(res)}`);
    httpSamples.push(elapsed);
    if (i === 0) {
      const payload = apiJson(res, 'scaled drilldown');
      httpPaths.push(payload.pagination.total);
      check(
        'scaled drilldown keeps the exact total',
        payload.pagination.total === expectedPathTotal + SCALE_PATH_KEYS,
        `total=${payload.pagination.total}`,
      );
    }
  }
  const httpP50 = percentile(httpSamples, 0.5);
  const httpP95 = percentile(httpSamples, 0.95);
  log(`  drilldown HTTP P50=${httpP50}ms P95=${httpP95}ms (n=${PERF_RUNS}, cache reset before each)`);

  const bench = apiJson(
    await request(
      pb,
      'GET',
      `/api/test/analytics-ranking/bench?dimension=path&fromDay=${encodeURIComponent(d29)}&toDay=${encodeURIComponent(today)}&limit=100&runs=${BENCH_RUNS}`,
    ),
    'ranking bench',
  );
  const doubleP50 = median(bench.double);
  const doubleP95 = percentile(bench.double, 0.95);
  const singleP50 = median(bench.single);
  const singleP95 = percentile(bench.single, 0.95);
  log(
    `  SQL double-aggregation P50=${round(doubleP50)}ms P95=${round(doubleP95)}ms;`
    + ` single-aggregation P50=${round(singleP50)}ms P95=${round(singleP95)}ms (rows=${bench.rows})`,
  );
  log('  plan baseline: double 87.02ms / single 41.85ms');
  check(
    `one aggregation is faster than the double aggregation at ${VISITS} rows`,
    singleP50 < doubleP50,
    `single=${round(singleP50)}ms double=${round(doubleP50)}ms`,
  );

  await resetCaches(pb);
  await resetStats(pb);
  const scaledOverview = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', admin), 'scaled 30d overview');
  const scaledStats = await rankingStats(pb);
  log(`  scaled overview stats=${JSON.stringify(scaledStats)}`);
  check(
    'overview still skips the pagination total at scale',
    scaledStats.rankingTotals === 0
      && scaledStats.rankingPages >= scaledStats.rankingCalls
      && scaledStats.rankingPages <= scaledStats.rankingCalls * 2,
    `totals=${scaledStats.rankingTotals} calls=${scaledStats.rankingCalls} pages=${scaledStats.rankingPages}`,
  );
  check(
    'overview labels stay bounded at 100k rows',
    scaledStats.postLabelRows <= 10,
    `rows=${scaledStats.postLabelRows}`,
  );
  check(
    'overview metrics stay sane at scale (raw seeds never leak into the finalized days)',
    (scaledOverview.metrics.pageViews || 0) >= expected.range30d.pageViews
      && scaledOverview.availability.views === true,
    `pageViews=${scaledOverview.metrics.pageViews}`,
  );

  return {
    overviewStats,
    labelStats,
    httpSamples,
    bench,
    scaledStats,
  };
}

// ---------------------------------------------------------------- main

async function main() {
  assert(PB_OVERRIDE === null || typeof PB_OVERRIDE === 'string', '--pb requires an explicit binary path');
  assert(QUERY_JS_OVERRIDE === null || typeof QUERY_JS_OVERRIDE === 'string', '--query-js requires an explicit file path');
  assert(Number.isFinite(VISITS) && VISITS >= 1000, `--visits must be >= 1000, got ${VISITS}`);

  log(`repo: ${REPO}`);
  const bin = await ensurePocketBase();
  log(`pocketbase version: ${versionOf(bin).output}`);

  await mkdir(RUN_ROOT, { recursive: true });
  const root = await mkdtemp(path.join(RUN_ROOT, 'analytics-ranking-'));
  const port = await getFreePort();
  log(`temp: ${path.relative(REPO, root)} (port ${port})`);

  let pb = new PocketBase(bin, root, port);
  let failure = null;
  let summary = null;

  try {
    await mkdir(pb.hooksDir(), { recursive: true });
    await mkdir(pb.migrationsDir(), { recursive: true });
    await mkdir(pb.dataDir(), { recursive: true });

    // 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
    // "no such table: _collections"。
    const bootstrapRoot = path.join(root, '_bootstrap_empty');
    await mkdir(bootstrapRoot, { recursive: true });
    const bootstrap = new PocketBase(bin, root, port);
    bootstrap.logFile = path.join(root, 'pocketbase-bootstrap.log');
    bootstrap.hooksDir = () => bootstrapRoot;
    bootstrap.migrationsDir = () => bootstrapRoot;
    try {
      await bootstrap.start();
    } finally {
      await bootstrap.stop();
    }

    await copyTree(path.join(REPO, 'pb_hooks'), pb.hooksDir());
    await copyTree(path.join(REPO, 'pb_migrations'), pb.migrationsDir());
    if (QUERY_JS_OVERRIDE) {
      const override = path.resolve(String(QUERY_JS_OVERRIDE));
      const source = await readFile(override, 'utf8');
      assert(source.length > 0, `--query-js file is empty: ${override}`);
      await writeFile(path.join(pb.hooksDir(), 'lib', 'analytics_query.js'), source);
      log(`analytics_query override: ${path.relative(REPO, override)} (${source.length} bytes)`);
    }
    for (const fixture of FIXTURES) {
      const source = await readFile(fixture.source, 'utf8');
      assert(source.length > 0, `fixture is empty: ${path.relative(REPO, fixture.source)}`);
      await writeFile(path.join(pb.hooksDir(), fixture.target), source);
    }
    log(
      `prepared: pb_hooks=${(await readdir(pb.hooksDir())).length} entries,`
      + ` pb_migrations=${(await readdir(pb.migrationsDir())).length} entries,`
      + ` fixtures=${FIXTURES.length}`,
    );

    const health = await pb.start();
    log(`health: ${health.status} ${JSON.stringify(health.body)}`);

    summary = await runRankingFlow(pb);

    const fatal = await pb.fatalExcerpt();
    assert(!fatal, `PocketBase logged a Go fatal error during the ranking suite:\n${fatal}`);
  } catch (error) {
    failure = error;
    console.error('\nANALYTICS RANKING SUITE FAILED:', error && error.stack ? error.stack : error);
    console.error('\n---- pocketbase log (tail) ----');
    console.error(await pb.tailLog(160));
    const fatal = await pb.fatalExcerpt();
    if (fatal) {
      console.error('\n---- pocketbase fatal excerpt (raw) ----');
      console.error(fatal);
    }
    console.error(`\n---- pocketbase child exitCode=${pb.child ? pb.child.exitCode : null} ----`);
  } finally {
    await pb.stop();
    if (KEEP) {
      log(`kept temp dir: ${root}`);
    } else {
      await rm(root, { recursive: true, force: true });
    }
  }

  const failed = results.filter((row) => !row.ok);
  log('\n---------------- ranking contract summary ----------------');
  log(`checks: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    for (const row of failed) log(`  FAIL ${row.label}${row.detail ? ' :: ' + row.detail : ''}`);
  }
  if (summary) {
    log(
      `overview SQL: calls=${summary.overviewStats.rankingCalls} pages=${summary.overviewStats.rankingPages}`
      + ` totals=${summary.overviewStats.rankingTotals} sql=${summary.overviewStats.sqlQueries}`,
    );
    log(
      `drilldown SQL at scale: sql=${summary.scaledStats.sqlQueries}`
      + ` totals=${summary.scaledStats.rankingTotals} labels=${summary.scaledStats.postLabelRows}`,
    );
    log(
      `drilldown HTTP samples (ms): ${summary.httpSamples.join(',')}`,
    );
    log(`bench double (ms): ${summary.bench.double.join(',')}`);
    log(`bench single (ms): ${summary.bench.single.join(',')}`);
  }

  if (failure) {
    log('\nRESULT: FAIL (fatal error)');
    process.exitCode = 1;
    return;
  }
  if (failed.length) {
    log('\nRESULT: FAIL');
    process.exitCode = 1;
    return;
  }
  log('\nRESULT: PASS');
}

main().catch((error) => {
  console.error('DRIVER FAILED:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
