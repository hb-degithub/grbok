#!/usr/bin/env node
// Task 2 真实 PocketBase 驱动：analytics schema / 文章归属 / 可信地理采集 /
// 公开地理脱敏。
//
// 用途：
//   node scripts/test-analytics-local.mjs            # 完整 RED→GREEN 证据
//   node scripts/test-analytics-local.mjs --keep     # 保留临时运行根用于排错
//
// 复用 scripts/test-pentest-remediation-local.mjs 的隔离与生命周期模式：
//   - 只在本地回环端口、仓库 tmp/ 下的随机临时目录运行（tmp/ 已 gitignored）；
//   - 复制生产 pb_hooks/ 与 pb_migrations/，再只放入两个测试夹具；
//   - 全新数据目录先以空迁移目录引导一次，否则 001 迁移会报 no such table: _collections；
//   - 每次运行都在 finally 中终止 PocketBase 与 GeoLite2 桩进程；--keep 保留临时目录。
//
// 版本固定 PocketBase 0.22.48，从官方 release 下载到 tmp/pocketbase-v0.22.48/。
// 下载/解压纯 Node 实现，解压后必须用 `--version` 校验，绝不假装下载成功。
//
// 地理内网通道：本驱动在 127.0.0.1 上起一个 admin-auth GeoLite2 桩，通过
// MAIL_GATEWAY_INTERNAL_URL 指给 PocketBase，用于验证「不可信 peer 伪造的
// ali-ip-country 不会改变国家，GeoLite2 的 CN 结果仍然落地」。桩固定返回 CN。
//
// 可信代理：PB_TRUSTED_PROXY_IPS=10.255.2.0/24（本机真实 peer 是 127.0.0.1，
// 因此 HTTP 请求一律不可信；夹具用伪造 remoteAddr=10.255.2.9 验证可信分支）。

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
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
  { source: path.join(REPO, 'tests', 'frontend-backend', 'analytics_schema_fixture.pb.js'), target: 'analytics_schema_fixture.pb.js' },
  { source: path.join(REPO, 'tests', 'frontend-backend', 'stats_friend_fixture.pb.js'), target: 'stats_friend_fixture.pb.js' },
];

const TRUSTED_PROXY_CIDR = '10.255.2.0/24';
const LEGACY_UA = 'StatsFixtureUA/1.0';
const ANALYTICS_UA = 'AnalyticsSchemaUA/1.0';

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
// RED 证据：只在隔离副本里剔除指定迁移（可逗号分隔），绝不改动工作树里的迁移文件。
// 用于证明「没有本迁移时夹具在真实 PB 上以 missing collection 失败」。
const EXCLUDE_MIGRATIONS = String(arg('exclude-migration', '') || '')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function brief(res) {
  if (!res) return '(no response)';
  const body = res.body || {};
  const code = body.code || (body.data && body.data.code) || '';
  const message = body.message || '';
  return `${res.status}${message ? ' ' + String(message).slice(0, 160) : ''}${code ? ' code=' + code : ''}${body.detail ? ' detail=' + String(body.detail).slice(0, 300) : ''}`;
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

async function http(base, method, urlPath, { body, form, headers = {}, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(base + urlPath, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(form !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : form,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON response */ }
    return { status: response.status, body: json, text: text.slice(0, 800) };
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
  constructor(bin, root, port, extraEnv) {
    this.bin = bin;
    this.root = root;
    this.port = port;
    this.extraEnv = extraEnv || {};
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
      // 隔离运行根关闭 PB 0.22 的 automigrate：夹具会临时把某个集合的 createRule
      // 改成 '' 并随即恢复，automigrate 会为同一秒内的两次 saveCollection 生成
      // 同名迁移文件，触发 `UNIQUE constraint failed: _migrations.file`。
      // 这只是测试驱动的启动参数，不改变生产行为（生产只通过 pb_migrations 建表）。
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
        ADMIN_AUTH_RP_ID: 'localhost',
        ADMIN_AUTH_ORIGIN: `http://127.0.0.1:${this.port}`,
        MAIL_GATEWAY_ENABLED: 'false',
        MAIL_ACCOUNT_ENABLED: 'false',
        MAIL_OTP_ENABLED: 'false',
        MAIL_ARCHIVE_API_ENABLED: 'false',
        PUBLIC_SITE_URL: `http://127.0.0.1:${this.port}`,
        PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${this.port}`,
        BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${this.port}`,
        TZ: 'Asia/Shanghai',
        ...this.extraEnv,
      },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    closeSync(fd);

    const deadline = Date.now() + 60000;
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
    throw new Error(`PocketBase did not become healthy within 60s\n${await this.tailLog()}`);
  }

  async tailLog(lines = 120) {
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

// admin-auth 的 GeoLite2 桩：实现 /internal/mail/geo/lookup（默认固定返回 CN），
// 并可用 POST /__mode {"degraded":true} 切换成 MMDB 缺失时的 degraded 响应，
// GET /__state 返回 { degraded, lookups } 供驱动断言降级与缓存命中次数。
// PB 侧会带签名头，本桩不校验签名——被测的是 PB 侧的可信 peer 判定与降级路径。
async function startGeoLiteStub(port) {
  const state = { degraded: false, lookups: 0 };
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = String(req.url || '');
      if (req.method === 'GET' && url.startsWith('/__state')) {
        sendJson(res, 200, { ok: true, degraded: state.degraded, lookups: state.lookups });
        return;
      }
      if (req.method === 'POST' && url.startsWith('/__mode')) {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
        state.degraded = body.degraded === true;
        sendJson(res, 200, { ok: true, degraded: state.degraded, lookups: state.lookups });
        return;
      }
      if (req.method !== 'POST' || !url.startsWith('/internal/mail/geo/lookup')) {
        sendJson(res, 404, { ok: false });
        return;
      }
      state.lookups += 1;
      if (state.degraded) {
        // 模拟 admin-auth geo.mjs 在 MMDB 缺失/不可读时的真实响应。
        sendJson(res, 200, { ok: true, country: '', region_code: '', city: '', degraded: true });
        return;
      }
      let ip = '';
      try { ip = String(JSON.parse(Buffer.concat(chunks).toString('utf8')).ip || ''); } catch { ip = ''; }
      if (!ip) {
        sendJson(res, 400, { ok: false, code: 'INVALID_IP' });
        return;
      }
      sendJson(res, 200, { ok: true, country: 'CN', region_code: 'beijing', city: '北京' });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, state };
}

async function geoStubJson(port, pathname, options) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, options);
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function setGeoStubDegraded(port, degraded) {
  return geoStubJson(port, '/__mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ degraded: degraded === true }),
  });
}

async function geoStubState(port) {
  return geoStubJson(port, '/__state');
}

// ---------------------------------------------------------------- 套件

async function trackView(pb, body, { ua, headers } = {}) {
  return request(pb, 'POST', '/api/track-view', {
    body,
    headers: {
      'User-Agent': ua || ANALYTICS_UA,
      ...(headers || {}),
    },
  });
}

async function lookup(pb, pathValue, postId) {
  const query = '?path=' + encodeURIComponent(pathValue) + (postId ? '&post=' + encodeURIComponent(postId) : '');
  return request(pb, 'GET', '/api/test/analytics-schema/lookup' + query);
}

// 旧统计夹具的真实 HTTP 前置：ps1 里由 PowerShell 发出的同一组请求。
// 夹具 inspect 依赖这些行存在（/hash-a、/hash-b、/ref-*），以及与 ps1 相同的
// "1 次有效友链点击" 计数。
async function runLegacyStatsFlow(pb) {
  log('\n[legacy-stats] seed fixture');
  const setup = await request(pb, 'POST', '/api/test/stats-friend/setup');
  assert(setup.status === 200, `stats fixture setup returned ${brief(setup)}`);
  const showUrl = String((setup.body && setup.body.showUrl) || '');
  const hiddenUrl = String((setup.body && setup.body.hiddenUrl) || '');
  const unknownUrl = String((setup.body && setup.body.unknownUrl) || '');
  assert(showUrl && hiddenUrl && unknownUrl, 'stats fixture did not return friend urls');

  const invalidTargets = [
    { label: 'empty target', target: '', expected: 400 },
    { label: 'javascript target', target: 'javascript:alert(1)', expected: 400 },
    { label: 'hidden target', target: hiddenUrl, expected: 400 },
    { label: 'unknown target', target: unknownUrl, expected: 400 },
  ];
  for (const item of invalidTargets) {
    const res = await trackView(pb, { path: '/links', event: 'link_click', target: item.target }, { ua: LEGACY_UA });
    assert(res.status === item.expected, `${item.label} returned ${brief(res)}, expected ${item.expected}`);
  }
  const validClick = await trackView(pb, { path: '/links', event: 'link_click', target: showUrl }, { ua: LEGACY_UA });
  assert(validClick.status === 202, `visible friend target returned ${brief(validClick)}`);

  const pageviews = [
    { path: '/hash-a', referrer: '' },
    { path: '/hash-b', referrer: '' },
    { path: '/ref-token', referrer: 'https://ref.example/path?token=must-not-persist#fragment' },
    { path: '/ref-non-http', referrer: 'mailto:test@example.invalid' },
    { path: '/ref-userinfo', referrer: 'https://user:pass@ref.example/private' },
    { path: '/ref-control', referrer: 'https://ref.example/\u0001bad' },
  ];
  for (const item of pageviews) {
    const res = await trackView(
      pb,
      { path: item.path, event: 'pageview', target: showUrl, referrer: item.referrer },
      { ua: LEGACY_UA },
    );
    assert(res.status === 202, `legacy pageview ${item.path} returned ${brief(res)}`);
  }

  log('[legacy-stats] fixture inspect');
  const inspect = await request(pb, 'GET', '/api/test/stats-friend/inspect');
  assert(inspect.status === 200, `stats fixture inspect returned ${brief(inspect)}`);
  const body = inspect.body || {};
  assert(body.code === 'PASS', `stats fixture inspect code=${JSON.stringify(body.code)}`);
  assert(body.observed && Number(body.observed.geoSeedRows) >= 5, `legacy geo seed rows missing: ${JSON.stringify(body.observed && body.observed.geoSeedRows)}`);
  assert(body.observed.analyticsContractChecks === 'PASS', 'legacy fixture could not load Task 1 contract modules in JSVM');
  log(`  code=PASS geoSeedRows=${body.observed.geoSeedRows} legacy top clicks=${JSON.stringify(body.observed.top)}`);

  log('[legacy-stats] public /api/blog-stats geo still safe');
  const legacyStats = await request(pb, 'GET', '/api/blog-stats?geo=1');
  assert(legacyStats.status === 200, `/api/blog-stats returned ${brief(legacyStats)}`);
  const raw = legacyStats.text || '';
  assert(!/"visitor_hash"/.test(raw), 'legacy blog-stats leaked visitor_hash');
  assert(!/"city"/.test(raw), 'legacy blog-stats leaked city');
  assert(!/"regions"/.test(raw), 'legacy blog-stats still exposes geo.regions');
  const countries = (legacyStats.body && legacyStats.body.geo && legacyStats.body.geo.countries) || [];
  // 2026-11-26 复审：旧 /api/blog-stats 也遵守同一公开口径 —— 只有离散等级，
  // 没有国家级精确计数，避免与新接口口径漂移后又被旧路由拿来差分。
  for (const country of countries) {
    assert(typeof country.views === 'undefined', `legacy blog-stats leaked country views for ${country.country}`);
    assert(typeof country.uniqueVisitors === 'undefined', `legacy blog-stats leaked country uniqueVisitors for ${country.country}`);
    assert(
      country.level === 'low' || country.level === 'medium' || country.level === 'high',
      `legacy blog-stats country ${country.country} level=${JSON.stringify(country.level)}`,
    );
  }
  assert(
    /[0-9]/.test(JSON.stringify(countries)) === false,
    `legacy blog-stats countries must not contain numeric values: ${JSON.stringify(countries)}`,
  );
  assert(countries.some((c) => c.country === 'CN'), 'legacy blog-stats did not disclose the seeded CN cohort');
  const legacyCodes = countries.map((c) => String(c.country));
  assert(
    legacyCodes.join(',') === legacyCodes.slice().sort().join(','),
    `legacy blog-stats countries must be sorted by country code ascending, got ${JSON.stringify(legacyCodes)}`,
  );
  log(`  countries=${JSON.stringify(countries)}`);
}

async function runAnalyticsFlow(pb, geoPort) {
  log('\n[analytics] fixture setup (schema + seeds)');
  const setup = await request(pb, 'POST', '/api/test/analytics-schema/setup');
  assert(setup.status === 200, `analytics fixture setup returned ${brief(setup)}`);
  const seeds = setup.body || {};
  for (const flag of ['relationPreserved', 'deletedPostGone', 'duplicateDayRejected', 'duplicateDimensionRejected', 'duplicateMetaRejected', 'emptyRuleRejected']) {
    assert(seeds[flag] === true, `fixture setup flag ${flag} is ${JSON.stringify(seeds[flag])}`);
  }
  assert(
    seeds.relationPreservedPostId === '' || seeds.relationPreservedPostId === seeds.deletedId,
    `preserved page view kept an unexpected post id (get=${JSON.stringify(seeds.relationPreservedPostId)} raw=${JSON.stringify(seeds.relationRawPostId)} expected='' or ${seeds.deletedId})`,
  );
  log(`  relation preserved after post delete: row kept, post_id=${JSON.stringify(seeds.relationPreservedPostId)} (PB 0.22 unsets non-cascade relation values)`);
  log(`  schema guard rejects createRule='' (empty string = public): ${seeds.emptyRuleRejected}`);
  log(`  published=${seeds.publishedSlug} archived=${seeds.archivedSlug} zeroDay=${seeds.yesterday}`);

  log('[analytics] full path normalization + post attribution (forged header from untrusted peer)');
  const forged = { 'ali-ip-country': 'US', 'ali-geo-country': 'US', 'ali-geo-region': 'california', 'ali-geo-city': 'Los Angeles' };
  const publishedProbe = await trackView(
    pb,
    { path: `/posts/${seeds.publishedSlug}?utm_source=test#comments`, event: 'pageview' },
    { headers: forged },
  );
  assert(publishedProbe.status === 202, `published track-view returned ${brief(publishedProbe)}`);
  const publishedRow = await lookup(pb, `/posts/${seeds.publishedSlug}`, seeds.publishedId);
  assert(publishedRow.status === 200, `published lookup returned ${brief(publishedRow)}`);
  assert(publishedRow.body.found === true, 'published track-view did not write a normalized page_views row');
  assert(publishedRow.body.row.path === `/posts/${seeds.publishedSlug}`, `stored path is ${JSON.stringify(publishedRow.body.row.path)}, expected the normalized pathname`);
  assert(publishedRow.body.row.postId === seeds.publishedId, `stored post_id is ${JSON.stringify(publishedRow.body.row.postId)}`);
  assert(publishedRow.body.row.country === 'CN', `forged ali-ip-country was trusted from an untrusted peer (country=${JSON.stringify(publishedRow.body.row.country)})`);
  assert(publishedRow.body.row.country !== 'US', 'forged country US was stored');
  assert(publishedRow.body.row.geoStatus === 'resolved', `geo_status is ${JSON.stringify(publishedRow.body.row.geoStatus)}, expected resolved via GeoLite2`);
  assert(publishedRow.body.postViews === 1, `published posts.views is ${JSON.stringify(publishedRow.body.postViews)}, expected 1`);
  // 夹具在 setup 里已为同一 path 种入一条历史 raw 行（无 post_id），本次事件再加一条。
  assert(publishedRow.body.rowCount === 2, `published path row count is ${publishedRow.body.rowCount}, expected 2 (1 seeded history + 1 new)`);
  log(`  path=${publishedRow.body.row.path} postId=record country=${publishedRow.body.row.country} geoStatus=${publishedRow.body.row.geoStatus} views=${publishedRow.body.postViews}`);

  const duplicateProbe = await trackView(pb, { path: `/posts/${seeds.publishedSlug}?utm_source=test#comments`, event: 'pageview' });
  assert(duplicateProbe.status === 202, `duplicate track-view returned ${brief(duplicateProbe)}`);
  const afterDuplicate = await lookup(pb, `/posts/${seeds.publishedSlug}`, seeds.publishedId);
  assert(afterDuplicate.body.postViews === 1, `duplicate same-visitor view inflated posts.views to ${afterDuplicate.body.postViews}`);
  // 原始行继续保留（page_views 是全量事件），只有 posts.views 去重。
  assert(afterDuplicate.body.rowCount === 3, `duplicate view did not keep the raw row (rowCount=${afterDuplicate.body.rowCount}, expected 3)`);

  log('[analytics] archived / draft / unknown posts never write new raw rows');
  // 上架期历史已经存在一条带归属的 archived raw 行（夹具用 DAO 直接种子），
  // 新采集绝不能再产生第二条：articles 下架后唯一归属来源是既有 raw 行。
  const archivedBefore = await lookup(pb, `/posts/${seeds.archivedSlug}`, seeds.archivedId);
  assert(archivedBefore.body.found === true, 'fixture did not seed the archived historical raw row');
  assert(archivedBefore.body.row.postId === seeds.archivedId,
    `seeded archived raw row lost its attribution (postId=${JSON.stringify(archivedBefore.body.row.postId)})`);
  const archivedProbe = await trackView(pb, { path: `/posts/${seeds.archivedSlug}`, event: 'pageview' });
  assert(archivedProbe.status === 202, `archived track-view returned ${brief(archivedProbe)}`);
  const archivedAfter = await lookup(pb, `/posts/${seeds.archivedSlug}`, seeds.archivedId);
  assert(archivedAfter.body.rowCount === archivedBefore.body.rowCount,
    `archived track-view wrote a page_views row (before=${archivedBefore.body.rowCount} after=${archivedAfter.body.rowCount})`);
  assert(archivedAfter.body.rowCount === 1, `archived raw row count is ${archivedAfter.body.rowCount}, expected only the seeded history row`);
  assert(archivedAfter.body.row.postId === seeds.archivedId, 'archived historical attribution was destroyed');
  assert(archivedAfter.body.postViews === 0, `archived post posts.views is ${archivedAfter.body.postViews}, expected 0`);
  assert(archivedAfter.body.postStatus === 'archived', `archived post status is ${JSON.stringify(archivedAfter.body.postStatus)}`);

  const draftProbe = await trackView(pb, { path: `/posts/${seeds.draftSlug}`, event: 'pageview' });
  assert(draftProbe.status === 202, `draft track-view returned ${brief(draftProbe)}`);
  const draftRow = await lookup(pb, `/posts/${seeds.draftSlug}`, seeds.draftId);
  assert(draftRow.body.rowCount === 0, `draft track-view wrote ${draftRow.body.rowCount} page_views row(s), expected 0`);
  assert(draftRow.body.postViews === 0, `draft post posts.views is ${draftRow.body.postViews}, expected 0`);
  assert(draftRow.body.postStatus === 'draft', `draft post status is ${JSON.stringify(draftRow.body.postStatus)}`);

  log('[analytics] unresolved /posts/<slug> never leaks into the path dimension');
  const goneSlug = 'analytics-schema-unresolved-' + String(Date.now()).slice(-6);
  const goneProbe = await trackView(pb, { path: `/posts/${goneSlug}`, event: 'pageview' });
  assert(goneProbe.status === 202, `unresolved post track-view returned ${brief(goneProbe)}`);
  const goneRow = await lookup(pb, `/posts/${goneSlug}`);
  assert(goneRow.body.found === false, 'unresolved post slug was written as a raw page_views path');
  assert(goneRow.body.rowCount === 0, `unresolved slug wrote ${goneRow.body.rowCount} page_views row(s)`);

  log('[analytics] non-post paths keep working with query/fragment stripped');
  const plainProbe = await trackView(pb, { path: '/probe/plain?x=1#frag', event: 'pageview' });
  assert(plainProbe.status === 202, `non-post track-view returned ${brief(plainProbe)}`);
  const plainRow = await lookup(pb, '/probe/plain');
  assert(plainRow.body.found === true, 'non-post pageview was not recorded');
  assert(plainRow.body.row.path === '/probe/plain', `non-post stored path is ${JSON.stringify(plainRow.body.row.path)}`);
  assert(plainRow.body.row.postId === '', 'non-post pageview must not carry a post id');

  // 2026-11-26 复审：admin-auth 在 MMDB 缺失/不可读时返回 degraded:true。
  // PB 必须把它记成 unavailable（未部署），绝不能记成 unresolved（配置了却解析失败）。
  log('[analytics] degraded GeoLite2 stub maps to unavailable (not unresolved)');
  const degradedStamp = String(Date.now()).slice(-6);
  const degradedPath = '/probe/degraded-' + degradedStamp;
  const degradedMode = await setGeoStubDegraded(geoPort, true);
  assert(
    degradedMode.status === 200 && degradedMode.body && degradedMode.body.degraded === true,
    `GeoLite2 stub did not enter degraded mode: ${JSON.stringify(degradedMode)}`,
  );
  const degradedProbe = await trackView(
    pb,
    { path: degradedPath, event: 'pageview' },
    { ua: 'AnalyticsDegradedUA/' + degradedStamp },
  );
  assert(degradedProbe.status === 202, `degraded track-view returned ${brief(degradedProbe)}`);
  const degradedRow = await lookup(pb, degradedPath);
  assert(degradedRow.body.found === true, 'degraded-mode pageview was not recorded');
  assert(
    degradedRow.body.row.geoStatus === 'unavailable',
    `degraded MMDB stored geo_status=${JSON.stringify(degradedRow.body.row.geoStatus)}, expected unavailable`,
  );
  assert(
    degradedRow.body.row.country === '',
    `degraded MMDB must not store a country (${JSON.stringify(degradedRow.body.row.country)})`,
  );
  const degradedReset = await setGeoStubDegraded(geoPort, false);
  assert(degradedReset.body && degradedReset.body.degraded === false, 'GeoLite2 stub did not leave degraded mode');

  // 进程内缓存：同一当日 visitor hash 的两次 pageview 只允许一次内网 GeoLite2 查询。
  log('[analytics] one GeoLite2 lookup per visitor-day (in-process short TTL cache)');
  const cacheStamp = String(Date.now()).slice(-6);
  const cacheUa = 'AnalyticsCacheUA/' + cacheStamp;
  const lookupBefore = await geoStubState(geoPort);
  const cacheProbeA = await trackView(pb, { path: '/probe/cache-a-' + cacheStamp, event: 'pageview' }, { ua: cacheUa });
  assert(cacheProbeA.status === 202, `cache probe A returned ${brief(cacheProbeA)}`);
  const cacheProbeB = await trackView(pb, { path: '/probe/cache-b-' + cacheStamp, event: 'pageview' }, { ua: cacheUa });
  assert(cacheProbeB.status === 202, `cache probe B returned ${brief(cacheProbeB)}`);
  const lookupAfter = await geoStubState(geoPort);
  const lookups = Number(lookupAfter.body && lookupAfter.body.lookups || 0)
    - Number(lookupBefore.body && lookupBefore.body.lookups || 0);
  assert(
    lookups === 1,
    `same visitor-day made ${lookups} GeoLite2 lookup(s), expected exactly 1 (second request must hit the cache)`,
  );
  const cachedA = await lookup(pb, '/probe/cache-a-' + cacheStamp);
  const cachedB = await lookup(pb, '/probe/cache-b-' + cacheStamp);
  assert(cachedA.body.row.geoStatus === 'resolved' && cachedB.body.row.geoStatus === 'resolved',
    `cached and fresh pageviews must both be resolved (${JSON.stringify([cachedA.body.row.geoStatus, cachedB.body.row.geoStatus])})`);

  log('\n[analytics] fixture inspect (schema/rules/indexes/geo/public DTO)');
  const inspect = await request(pb, 'GET', '/api/test/analytics-schema/inspect');
  assert(inspect.status === 200, `analytics fixture inspect returned ${brief(inspect)}`);
  const body = inspect.body || {};
  assert(body.code === 'PASS', `analytics fixture inspect code=${JSON.stringify(body.code)} stage=${JSON.stringify(body.stage)} detail=${JSON.stringify(body.detail)}`);
  const observed = body.observed || {};
  assert(observed.geo.untrustedCountry === 'CN', `untrusted forged header resolved to ${observed.geo.untrustedCountry}`);
  assert(observed.geo.trustedCountry === 'US', `trusted peer header was not accepted (${observed.geo.trustedCountry})`);
  assert(observed.geo.noHeaderStatus === 'unresolved', `configured-but-failed lookup status is ${observed.geo.noHeaderStatus}`);
  assert(observed.publicGeo.hasRegions === false, 'public geo still exposes regions');
  assert(observed.publicGeo.containsCity === false, 'public geo still exposes city');
  const disclosedCountries = observed.publicGeo.countries || [];
  for (const country of disclosedCountries) {
    assert(typeof country.views === 'undefined', `public geo leaked views for ${country.country}`);
    assert(typeof country.uniqueVisitors === 'undefined', `public geo leaked uniqueVisitors for ${country.country}`);
    assert(
      country.level === 'low' || country.level === 'medium' || country.level === 'high',
      `public geo country ${country.country} has level=${JSON.stringify(country.level)}`,
    );
  }
  // 设计 §8：公开国家等级不可与总量差分反推出小样本精确值。
  assert(
    /[0-9]/.test(JSON.stringify(disclosedCountries)) === false,
    `public geo.countries must not contain any numeric value: ${JSON.stringify(disclosedCountries)}`,
  );
  const disclosedJp = disclosedCountries.some((c) => c.country === 'JP');
  assert(disclosedJp === false, 'public geo disclosed the JP small cohort');
  const disclosedCn = disclosedCountries.some((c) => c.country === 'CN');
  assert(disclosedCn === true, 'public geo did not disclose the CN cohort');
  // 设计 §8：公开顺序固定按 country code 升序，不沿用精确 COUNT 顺序。
  // 夹具里 US 的精确浏览数（40）大于 CN，同属 low 档；按数量排序会得到 US,CN。
  const disclosedCodes = disclosedCountries.map((c) => String(c.country));
  assert(
    disclosedCodes.length >= 2
      && disclosedCodes.join(',') === disclosedCodes.slice().sort().join(','),
    `public geo.countries must be sorted by country code ascending (not exact count), got ${JSON.stringify(disclosedCodes)}`,
  );
  assert(
    disclosedCodes[0] === 'CN' && disclosedCodes.indexOf('US') !== -1,
    `public geo must keep CN before US although US has more exact rows, got ${JSON.stringify(disclosedCodes)}`,
  );
  log(`  relationPreserved=${observed.relationPreserved} zeroDay=${JSON.stringify(observed.zeroDay)}`);
  log(`  geo=${JSON.stringify(observed.geo)}`);
  log(`  publicGeo.countries=${JSON.stringify(observed.publicGeo.countries)}`);
}

// ---------------------------------------------------------------- main

async function main() {
  assert(PB_OVERRIDE === null || typeof PB_OVERRIDE === 'string', '--pb requires an explicit binary path');

  log(`repo: ${REPO}`);
  const bin = await ensurePocketBase();
  const version = versionOf(bin);
  log(`pocketbase version: ${version.output}`);

  await mkdir(RUN_ROOT, { recursive: true });
  const root = await mkdtemp(path.join(RUN_ROOT, 'analytics-schema-'));
  const port = await getFreePort();
  const geoPort = await getFreePort();
  log(`temp: ${path.relative(REPO, root)} (port ${port}, geoLite2 stub ${geoPort})`);

  const geoStub = await startGeoLiteStub(geoPort);
  const pb = new PocketBase(bin, root, port, {
    // 只信任「Caddy 所在网段」：本机 127.0.0.1 的 HTTP 请求一律不可信，
    // 夹具用伪造 remoteAddr=10.255.2.9 覆盖可信分支。
    PB_TRUSTED_PROXY_IPS: TRUSTED_PROXY_CIDR,
    MAIL_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${geoPort}`,
  });
  let failure = null;

  try {
    await mkdir(pb.hooksDir(), { recursive: true });
    await mkdir(pb.migrationsDir(), { recursive: true });
    await mkdir(pb.dataDir(), { recursive: true });

    // 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
    // "no such table: _collections"。
    const bootstrapRoot = path.join(root, '_bootstrap_empty');
    await mkdir(bootstrapRoot, { recursive: true });
    const bootstrap = new PocketBase(bin, root, port, {});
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
    for (const name of EXCLUDE_MIGRATIONS) {
      await rm(path.join(pb.migrationsDir(), name), { force: true });
      log(`excluded migration from the isolated copy: ${name}`);
    }
    for (const fixture of FIXTURES) {
      const source = await readFile(fixture.source, 'utf8');
      assert(source.length > 0, `fixture is empty: ${path.relative(REPO, fixture.source)}`);
      await writeFile(path.join(pb.hooksDir(), fixture.target), source);
    }
    const hooks = await readdir(pb.hooksDir());
    const migrations = await readdir(pb.migrationsDir());
    log(`prepared: pb_hooks=${hooks.length} entries, pb_migrations=${migrations.length} entries, fixtures=${FIXTURES.length}`);

    const health = await pb.start();
    log(`health: ${health.status} ${JSON.stringify(health.body)}`);

    // 先跑 Task 2 夹具：RED 阶段必须是「analytics schema missing」，
    // 而不是被旧统计口径的其它问题挡住。
    await runAnalyticsFlow(pb, geoPort);
    await runLegacyStatsFlow(pb);

    const fatal = await pb.fatalExcerpt();
    assert(!fatal, `PocketBase logged a Go fatal error during the analytics suite:\n${fatal}`);

    log('\nANALYTICS SCHEMA SUITE PASSED');
  } catch (error) {
    failure = error;
    console.error('\nANALYTICS SCHEMA SUITE FAILED:', error && error.stack ? error.stack : error);
    console.error('\n---- pocketbase log (tail) ----');
    console.error(await pb.tailLog(160));
    const fatal = await pb.fatalExcerpt();
    if (fatal) {
      console.error('\n---- pocketbase fatal excerpt (raw) ----');
      console.error(fatal);
    }
    const exitCode = pb.child ? pb.child.exitCode : null;
    console.error(`\n---- pocketbase child exitCode=${exitCode} ----`);
  } finally {
    await pb.stop();
    await new Promise((resolve) => geoStub.server.close(resolve));
    if (KEEP) {
      log(`kept temp dir: ${root}`);
    } else {
      await rm(root, { recursive: true, force: true });
    }
  }

  if (failure) process.exitCode = 1;
}

main().catch((error) => {
  console.error('DRIVER FAILED:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
