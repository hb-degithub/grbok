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
  { source: path.join(REPO, 'tests', 'frontend-backend', 'analytics_rollup_fixture.pb.js'), target: 'analytics_rollup_fixture.pb.js' },
  { source: path.join(REPO, 'tests', 'frontend-backend', 'analytics_api_fixture.pb.js'), target: 'analytics_api_fixture.pb.js' },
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
    // 2026-11-27 Task 4：导出端点必须验证 X-Exported-Rows / X-Truncated /
    // Content-Disposition 响应头，因此驱动需要原始 header（只读，不改变既有调用方）。
    // rawText 保留完整响应体（CSV 导出需逐行断言），上限 2MB 防止意外巨型响应。
    return {
      status: response.status,
      body: json,
      text: text.slice(0, 800),
      rawText: text.length > 2 * 1024 * 1024 ? text.slice(0, 2 * 1024 * 1024) : text,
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
        // Task 4：drilldown / export 走真实 requireAdminStepUp，夹具按同一 secret
        // 生成 HMAC；缺少它时所有 step-up 请求都会 fail-closed 403。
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
    { path: '/', referrer: '' },
    { path: '/posts', referrer: '' },
    { path: '/tags', referrer: 'https://ref.example/path?token=must-not-persist#fragment' },
    { path: '/archive', referrer: 'mailto:test@example.invalid' },
    { path: '/about', referrer: 'https://user:pass@ref.example/private' },
    { path: '/projects', referrer: 'https://ref.example/\u0001bad' },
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

  log('[analytics] allowlisted static paths keep working with query/fragment stripped, forged paths ignored');
  const forgedProbe = await trackView(pb, { path: '/zq1745a', event: 'pageview' });
  assert(forgedProbe.status === 202, `forged track-view returned ${brief(forgedProbe)}`);
  const forgedRow = await lookup(pb, '/zq1745a');
  assert(forgedRow.body.found === false && forgedRow.body.rowCount === 0, `forged path must not be written: ${JSON.stringify(forgedRow.body)}`);

  const plainProbe = await trackView(pb, { path: '/about?x=1#frag', event: 'pageview' });
  assert(plainProbe.status === 202, `non-post track-view returned ${brief(plainProbe)}`);
  const plainRow = await lookup(pb, '/about');
  assert(plainRow.body.found === true, 'non-post pageview was not recorded');
  assert(plainRow.body.row.path === '/about', `non-post stored path is ${JSON.stringify(plainRow.body.row.path)}`);
  assert(plainRow.body.row.postId === '', 'non-post pageview must not carry a post id');

  // 2026-11-26 复审：admin-auth 在 MMDB 缺失/不可读时返回 degraded:true。
  // PB 必须把它记成 unavailable（未部署），绝不能记成 unresolved（配置了却解析失败）。
  log('[analytics] degraded GeoLite2 stub maps to unavailable (not unresolved)');
  const degradedStamp = String(Date.now()).slice(-6);
  const degradedPath = '/archive';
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
  const cacheProbeA = await trackView(pb, { path: '/links', event: 'pageview' }, { ua: cacheUa });
  assert(cacheProbeA.status === 202, `cache probe A returned ${brief(cacheProbeA)}`);
  const cacheProbeB = await trackView(pb, { path: '/projects', event: 'pageview' }, { ua: cacheUa });
  assert(cacheProbeB.status === 202, `cache probe B returned ${brief(cacheProbeB)}`);
  const lookupAfter = await geoStubState(geoPort);
  const lookups = Number(lookupAfter.body && lookupAfter.body.lookups || 0)
    - Number(lookupBefore.body && lookupBefore.body.lookups || 0);
  assert(
    lookups === 1,
    `same visitor-day made ${lookups} GeoLite2 lookup(s), expected exactly 1 (second request must hit the cache)`,
  );
  const cachedA = await lookup(pb, '/links');
  const cachedB = await lookup(pb, '/projects');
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

// ---------------------------------------------------------------- rollup 套件

// 固定 +08:00 的「当天中午」：让 backfill/retention 的 nowMs 与夹具种下的自然日
// 对齐，避免测试恰好跨过上海零点时把 D-1 当成 D-2。夹具自己也是用固定 +08:00
// 换算 UTC 起点，这里复用同一套算术（不读进程时区）。
function localNoonMs(day) {
  const [year, month, date] = String(day || '').split('-').map(Number);
  return Date.UTC(year, month - 1, date) - 8 * 3600000 + 12 * 3600000;
}

function indexDimensions(dimensions) {
  const index = new Map();
  for (const row of dimensions || []) index.set(`${row.dimension}:${row.key}`, row);
  return index;
}

function dimensionViews(dimensions, dimension) {
  let total = 0;
  for (const row of dimensions || []) {
    if (row.dimension === dimension) total += Number(row.pageViews || 0);
  }
  return total;
}

function assertRollupDimension(index, dimension, key, expected, label) {
  const row = index.get(`${dimension}:${key}`);
  assert(row, `${label}: missing analytics_daily_dimensions row ${dimension}:${key}`);
  assert(
    Number(row.pageViews) === Number(expected.pageViews),
    `${label}: ${dimension}:${key} pageViews=${row.pageViews}, expected ${expected.pageViews}`,
  );
  if (expected.visitorDays !== undefined) {
    assert(
      Number(row.visitorDays) === Number(expected.visitorDays),
      `${label}: ${dimension}:${key} visitorDays=${row.visitorDays}, expected ${expected.visitorDays}`,
    );
  }
}

async function rollupSnapshot(pb, day) {
  const res = await request(pb, 'GET', `/api/test/analytics-rollup/snapshot?day=${encodeURIComponent(day)}`);
  assert(res.status === 200, `rollup snapshot ${day} returned ${brief(res)}`);
  return res.body || {};
}

async function rollupRaw(pb, prefix) {
  const res = await request(pb, 'GET', `/api/test/analytics-rollup/raw?prefix=${encodeURIComponent(prefix)}`);
  assert(res.status === 200, `rollup raw ${prefix} returned ${brief(res)}`);
  return Number((res.body && res.body.total) || 0);
}

async function rollupRetention(pb, nowMs) {
  const res = await request(pb, 'POST', `/api/test/analytics-rollup/retention?nowMs=${encodeURIComponent(nowMs)}`);
  assert(res.status === 200, `rollup retention returned ${brief(res)}`);
  return (res.body && res.body.result) || {};
}

// Task 3 调度契约（源码层）：PB 0.22 的 cron 回调按源码字符串重新 eval，不能被
// 测试直接调用，所以这里静态锁定「只有一个 cron、旧无守卫清理已删除、回调自包含、
// pipeline 顺序/锁/finally/日志安全」这些不能被行为测试完全覆盖的约束。
async function runSchedulerContract() {
  const hookSource = await readFile(path.join(REPO, 'pb_hooks', 'stats_track.pb.js'), 'utf8');
  const libSource = await readFile(path.join(REPO, 'pb_hooks', 'lib', 'stats_lib.js'), 'utf8');

  const cronAdds = hookSource.match(/cronAdd\(/g) || [];
  assert(cronAdds.length === 1, `stats_track must register exactly one cron, found ${cronAdds.length}`);
  assert(hookSource.indexOf("cronAdd('analytics-daily-finalize'") !== -1, 'analytics-daily-finalize cron is missing');
  assert(
    hookSource.indexOf("cronAdd('page-views-retention-cleanup'") === -1,
    'the legacy unguarded page-views-retention-cleanup cron must be removed (single cleanup entry only)',
  );
  assert(
    hookSource.indexOf("require(__hooks + '/lib/stats_lib.js').runAnalyticsDailyFinalize") !== -1,
    'the cron callback must be self-contained (require stats_lib inside the callback, no IIFE closure)',
  );

  const pipelineStart = libSource.indexOf('function runAnalyticsDailyFinalize');
  const legacyStart = libSource.indexOf('function retentionCleanup(');
  assert(pipelineStart !== -1 && legacyStart > pipelineStart, 'stats_lib is missing the guarded daily pipeline');
  const pipeline = libSource.slice(pipelineStart, legacyStart);
  const backfillAt = pipeline.indexOf('.backfill(');
  const retentionAt = pipeline.indexOf('.retentionCleanup(');
  assert(backfillAt !== -1 && retentionAt > backfillAt, 'the daily pipeline must backfill before retention cleanup');
  assert(
    pipeline.indexOf('globalThis[ANALYTICS_DAILY_LOCK_KEY] === true') !== -1,
    'the daily pipeline must skip while the in-process lock is held',
  );
  assert(
    pipeline.indexOf('globalThis[ANALYTICS_DAILY_LOCK_KEY] = true') !== -1,
    'the daily pipeline must acquire the in-process lock',
  );
  const finallyAt = pipeline.indexOf('finally');
  assert(
    finallyAt !== -1 && pipeline.indexOf('globalThis[ANALYTICS_DAILY_LOCK_KEY] = false', finallyAt) > finallyAt,
    'the in-process lock must be released in finally (not a persistent lock)',
  );
  assert(pipeline.indexOf('.message') === -1, 'the daily pipeline must not log or surface internal error messages');
  assert(pipeline.indexOf('visitor_hash') === -1, 'the daily pipeline must not log or touch visitor_hash');

  const legacy = libSource.slice(legacyStart, libSource.indexOf('module.exports', legacyStart));
  assert(
    legacy.indexOf("require('./analytics_rollup.js').retentionCleanup") !== -1,
    'stats_lib.retentionCleanup must delegate to the guarded rollup cleanup',
  );
  assert(
    legacy.indexOf('DELETE FROM page_views') === -1,
    'stats_lib.retentionCleanup must never DELETE raw rows without a finalized watermark',
  );
  assert(
    legacy.indexOf('[stats][STATS_RETENTION_FAILED]') !== -1,
    'stats_lib.retentionCleanup must keep the legacy failure log marker',
  );

  // Task 3 reseed 夹具的锚点必须由驱动显式传入 setup 返回的 seed.d91：路由内部
  // 一旦用 Date.now() 重算 today-91，跨上海零点时锚点会漂到另一天，与 driver
  // 固定的 seed.today / nowMs 不一致（详见 task-3-report）。
  const rollupFixtureSource = await readFile(
    path.join(REPO, 'tests', 'frontend-backend', 'analytics_rollup_fixture.pb.js'),
    'utf8',
  );
  const reseedStart = rollupFixtureSource.indexOf(
    "routerAdd('POST', '/api/test/analytics-rollup/reseed-oldest'",
  );
  assert(reseedStart !== -1, 'the rollup fixture is missing the reseed-oldest route');
  const reseedEnd = rollupFixtureSource.indexOf('});', reseedStart);
  assert(reseedEnd > reseedStart, 'the reseed-oldest route is not closed');
  const reseedRoute = rollupFixtureSource.slice(reseedStart, reseedEnd);
  // 先剔除注释行：注释里提到 Date.now() 是在解释「为什么不允许」，不是墙钟依赖。
  const reseedCode = reseedRoute
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  assert(
    reseedCode.indexOf("e.queryParam('day')") !== -1,
    'reseed-oldest must take the anchor day from an explicit day=YYYY-MM-DD parameter',
  );
  assert(
    reseedCode.indexOf('Date.now()') === -1,
    'reseed-oldest must not derive its anchor from Date.now() (cross-midnight drift)',
  );
  assert(
    reseedCode.indexOf('time.localDay') === -1 && reseedCode.indexOf('time.shiftDay') === -1,
    'reseed-oldest must not recompute today-91 from the wall clock',
  );

  log('[scheduler] source contract: one analytics-daily-finalize cron -> guarded backfill+cleanup pipeline');
}

// Task 3 真实 PB 套件：日结（幂等替换）、零浏览日、连续水位、失败保留、回填、
// 固定 +08:00 日界、101 条 path 的 top100+other、以及 raw / rollup 对账。
// 夹具已自行把 page_views / analytics 集合清零，不影响前面跑完的 schema/legacy 套件。
async function runRollupFlow(pb) {
  log('\n[rollup] fixture setup (TZ=UTC PocketBase, fixed +08:00 day boundary)');
  const setup = await request(pb, 'POST', '/api/test/analytics-rollup/setup');
  assert(setup.status === 200, `rollup fixture setup returned ${brief(setup)}`);
  const seed = setup.body || {};
  assert(seed.ok === true, 'rollup fixture setup did not return ok=true');
  assert(seed.unknownKey === 'unknown', `rollup UNKNOWN_KEY=${JSON.stringify(seed.unknownKey)}`);
  assert(seed.topPathLimit === 100, `rollup TOP_PATH_LIMIT=${JSON.stringify(seed.topPathLimit)}`);
  const expected = seed.expected || {};
  const nowMs = localNoonMs(seed.today);
  log(`  today=${seed.today} yesterday=${seed.yesterday} oldest=${seed.d91} backfillDays=${seed.backfillDays}`);
  assert(seed.backfillDays === 91, `backfill day count ${seed.backfillDays}, expected 91 (D-91..D-1 inclusive)`);
  assert(
    seed.archivedRawPostId === seed.archivedId,
    `archived raw relation was not preserved (get=${JSON.stringify(seed.archivedRawPostId)} expected=${seed.archivedId})`,
  );
  log(`  deleted-post raw post_id after delete: ${JSON.stringify(seed.deletedRawPostId)} (PB 0.22 may clear the relation)`);

  const initial = await rollupSnapshot(pb, seed.yesterday);
  assert(initial.daily === null, 'a day produced a daily row before any finalize');
  assert(initial.meta.last_finalized_day === '', `watermark is ${JSON.stringify(initial.meta.last_finalized_day)} before finalize`);

  // 1. 最老的一天写入失败：事务回滚、水位不前进、保留原始行，清理不得删除。
  log('[rollup] forced failure on the oldest day keeps raw rows and the watermark');
  const failOn = await request(pb, 'POST', `/api/test/analytics-rollup/fail?day=${encodeURIComponent(seed.d91)}&enabled=1`);
  assert(failOn.status === 200, `fail toggle returned ${brief(failOn)}`);
  assert((await rollupRaw(pb, 'h91')) === 2, 'D-91 seed rows are missing before the failure run');

  const preFailureRetention = await rollupRetention(pb, nowMs);
  assert(preFailureRetention.deleted === 0, `pre-finalize retention deleted ${preFailureRetention.deleted} raw row(s)`);

  const failedBackfill = await request(pb, 'POST', `/api/test/analytics-rollup/backfill?nowMs=${encodeURIComponent(nowMs)}`);
  assert(failedBackfill.status === 400, `backfill must fail while D-91 insert is blocked, got ${brief(failedBackfill)}`);
  const failureText = JSON.stringify(failedBackfill.body || {});
  assert(failureText.includes(seed.d91), `backfill failure does not name the failed day: ${failureText.slice(0, 400)}`);
  // 失败对外只能带固定 stage/day 安全 code，不得外泄内部 error.message/SQL。
  assert(
    failureText.indexOf('fixture-forced-rollup-failure') === -1,
    `backfill failure leaked the internal error message: ${failureText.slice(0, 400)}`,
  );
  assert(
    (failedBackfill.body || {}).rollupCode === 'ROLLUP_TX_FAILED',
    `backfill failure code=${JSON.stringify((failedBackfill.body || {}).rollupCode)}`,
  );

  const afterFailure = await rollupSnapshot(pb, seed.d91);
  assert(afterFailure.daily === null, 'a failed day left a daily row behind (transaction did not roll back)');
  assert(
    afterFailure.meta.last_finalized_day === '',
    `watermark advanced across the failed day: ${JSON.stringify(afterFailure.meta.last_finalized_day)}`,
  );
  assert(
    afterFailure.meta.source_min_day === seed.d91,
    `source_min_day=${JSON.stringify(afterFailure.meta.source_min_day)}, expected ${seed.d91}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 2, 'the failed day raw rows were deleted');
  const failedRetention = await rollupRetention(pb, nowMs);
  assert(failedRetention.deleted === 0, `retention after a failed rollup deleted ${failedRetention.deleted} row(s)`);
  assert((await rollupRaw(pb, 'h91')) === 2, 'retention deleted raw rows for a day that never finalized');

  // 2. 去掉故障后重试：按日连续回填，随后才允许清理已汇总的最老一天。
  log('[rollup] retry backfill -> contiguous watermark + explicit zero days');
  const disableFail = await request(pb, 'POST', `/api/test/analytics-rollup/fail?day=${encodeURIComponent(seed.d91)}&enabled=0`);
  assert(disableFail.status === 200, `fail disable returned ${brief(disableFail)}`);
  const backfill = await request(pb, 'POST', `/api/test/analytics-rollup/backfill?nowMs=${encodeURIComponent(nowMs)}`);
  assert(backfill.status === 200, `backfill returned ${brief(backfill)}`);
  const backfillResult = (backfill.body && backfill.body.result) || {};
  assert(
    backfillResult.finalized === seed.backfillDays,
    `backfill finalized ${backfillResult.finalized} day(s), expected ${seed.backfillDays}`,
  );
  assert(
    backfillResult.last_finalized_day === seed.yesterday,
    `backfill watermark=${JSON.stringify(backfillResult.last_finalized_day)}, expected ${seed.yesterday}`,
  );
  assert(
    backfillResult.source_min_day === seed.d91,
    `backfill source_min_day=${JSON.stringify(backfillResult.source_min_day)}, expected ${seed.d91}`,
  );

  const dailyResponse = await request(pb, 'GET', '/api/test/analytics-rollup/daily');
  assert(dailyResponse.status === 200, `daily list returned ${brief(dailyResponse)}`);
  const dailyRows = (dailyResponse.body && dailyResponse.body.rows) || [];
  assert(dailyRows.length === seed.backfillDays, `daily rows=${dailyRows.length}, expected ${seed.backfillDays}`);
  const dailyByDay = new Map();
  for (const row of dailyRows) dailyByDay.set(row.day, row);
  assert(!dailyByDay.has(seed.today), 'backfill wrote a row for the unfinished current day');

  const zeroDay = await rollupSnapshot(pb, seed.d90);
  assert(zeroDay.daily, `zero-browse day ${seed.d90} has no analytics_daily row`);
  assert(
    zeroDay.daily.pageViews === 0 && zeroDay.daily.visitorDays === 0,
    `zero day ${seed.d90} stored pageViews=${zeroDay.daily.pageViews} visitorDays=${zeroDay.daily.visitorDays}`,
  );
  assert(zeroDay.dimensions.length === 0, `zero day ${seed.d90} wrote ${zeroDay.dimensions.length} dimension row(s)`);

  // 固定 +08:00 日界：PB 以 TZ=UTC 运行，仍必须把上海 23:59:59 归到 D-2、
  // 把正好等于 D-1 UTC 起点的行归到 D-1（用 DATE(created,'localtime') 会失败）。
  const boundaryBefore = await rollupSnapshot(pb, seed.d2);
  assert(
    boundaryBefore.daily && boundaryBefore.daily.pageViews === expected.d2.pageViews,
    `D-2 boundary row pageViews=${JSON.stringify(boundaryBefore.daily && boundaryBefore.daily.pageViews)}, expected ${expected.d2.pageViews}`,
  );
  const boundaryBeforeKeys = new Set((boundaryBefore.dimensions || []).map((row) => `${row.dimension}:${row.key}`));
  assert(boundaryBeforeKeys.has('path:/probe/boundary-before'), 'local 23:59:59 row was not attributed to D-2');

  // 3. D-1 主断言：总量、地理状态、post/path 互斥、各维度 explicit bucket。
  const main = await rollupSnapshot(pb, seed.yesterday);
  assert(main.daily, `D-1 ${seed.yesterday} has no daily row`);
  assert(main.daily.pageViews === expected.d1.pageViews, `D-1 pageViews=${main.daily.pageViews}, expected ${expected.d1.pageViews}`);
  assert(main.daily.visitorDays === expected.d1.visitorDays, `D-1 visitorDays=${main.daily.visitorDays}, expected ${expected.d1.visitorDays}`);
  assert(main.daily.geoResolved === expected.d1.geoResolved, `D-1 geoResolved=${main.daily.geoResolved}, expected ${expected.d1.geoResolved}`);
  assert(main.daily.geoUnavailable === expected.d1.geoUnavailable, `D-1 geoUnavailable=${main.daily.geoUnavailable}, expected ${expected.d1.geoUnavailable}`);
  assert(main.daily.geoUnresolved === expected.d1.geoUnresolved, `D-1 geoUnresolved=${main.daily.geoUnresolved}, expected ${expected.d1.geoUnresolved}`);
  assert(main.meta.last_finalized_day === seed.yesterday, `D-1 meta watermark=${JSON.stringify(main.meta.last_finalized_day)}`);
  assert(main.meta.source_min_day === seed.d91, `D-1 meta source_min_day=${JSON.stringify(main.meta.source_min_day)}`);
  assert(main.meta.timezone === 'Asia/Shanghai', `D-1 meta timezone=${JSON.stringify(main.meta.timezone)}`);

  const dims = indexDimensions(main.dimensions);
  assertRollupDimension(dims, 'post', seed.publishedId, { pageViews: expected.d1.postPublished }, 'D-1');
  assertRollupDimension(dims, 'post', 'unavailable', { pageViews: expected.d1.postUnavailable }, 'D-1');
  assert(!dims.has(`post:${seed.archivedId}`), 'archived post leaked its ID into the post dimension');
  assert(!dims.has(`post:${seed.deletedId}`), 'deleted post leaked its ID into the post dimension');

  const pathRows = (main.dimensions || []).filter((row) => row.dimension === 'path');
  assert(pathRows.length === expected.d1.pathRows, `path dimension rows=${pathRows.length}, expected ${expected.d1.pathRows}`);
  assert(pathRows.length <= 101, `path dimension rows=${pathRows.length}, expected <= 101 (top 100 + other)`);
  // top100+other 会按「浏览数降序、路径升序」截断：D-1 的 5 条孤立 path（含
  // /probe/boundary-start）都落在 other 里。other 的 visitorDays=3 证明它是对
  // 整批被截断的 path 重新 DISTINCT（m098 一个、m099..m101 共用一个、boundary
  // 一个），而不是把每个 path 的 visitor_days 相加（那会得到 5）；同时证明边界
  // 起点那一行的访客 hd1-boundary 确实被归到了 D-1。
  assertRollupDimension(dims, 'path', 'other', { pageViews: expected.d1.pathOther, visitorDays: expected.d1.pathOtherVisitors }, 'D-1');
  let pathViews = 0;
  for (const row of pathRows) {
    pathViews += Number(row.pageViews);
    assert(row.key.indexOf('/posts/') !== 0, `article path ${row.key} leaked into the path dimension`);
    assert(row.key !== 'unavailable', 'post/unavailable leaked into the path dimension');
  }
  assert(pathViews === expected.d1.pathViews, `path dimension views=${pathViews}, expected ${expected.d1.pathViews}`);
  const postViews = dimensionViews(main.dimensions, 'post');
  assert(
    postViews + pathViews === main.daily.pageViews,
    `post(${postViews}) + path(${pathViews}) != pageViews(${main.daily.pageViews})`,
  );
  for (const dimension of ['referrer', 'country', 'region', 'device']) {
    const total = dimensionViews(main.dimensions, dimension);
    assert(
      total === main.daily.pageViews,
      `${dimension} dimension views=${total}, expected ${main.daily.pageViews} (every row must land in an explicit bucket)`,
    );
  }
  // referrer 与 path 一样每天封顶 top 100 + other：103 个不同 referrer 键只能落
  // 101 行；被截断的 ref-m099/100/101 共用一个访客，other 重新 DISTINCT 后是 1。
  const referrerRows = (main.dimensions || []).filter((row) => row.dimension === 'referrer');
  assert(
    referrerRows.length === expected.d1.referrerRows,
    `referrer dimension rows=${referrerRows.length}, expected ${expected.d1.referrerRows} (top 100 + other)`,
  );
  assertRollupDimension(dims, 'referrer', 'other', {
    pageViews: expected.d1.referrerOther,
    visitorDays: expected.d1.referrerOtherVisitors,
  }, 'D-1');
  assertRollupDimension(dims, 'referrer', 'https://ref-a.example', { pageViews: expected.d1.referrerRefA, visitorDays: 1 }, 'D-1');
  assertRollupDimension(dims, 'referrer', 'unknown', { pageViews: 6, visitorDays: 6 }, 'D-1');
  assert(referrerRows.length <= 101, `referrer dimension rows=${referrerRows.length}, expected <= 101 (top 100 + other)`);
  assertRollupDimension(dims, 'country', 'unknown', { pageViews: expected.d1.countryUnknown }, 'D-1');
  assertRollupDimension(dims, 'country', 'CN', { pageViews: expected.d1.countryCn }, 'D-1');
  assertRollupDimension(dims, 'region', 'unknown', { pageViews: expected.d1.regionUnknown }, 'D-1');
  assertRollupDimension(dims, 'region', 'CN|unknown', { pageViews: expected.d1.regionCnUnknown }, 'D-1');
  assertRollupDimension(dims, 'region', 'CN|beijing', { pageViews: expected.d1.regionCnBeijing }, 'D-1');
  assertRollupDimension(dims, 'device', 'desktop', { pageViews: expected.d1.deviceDesktop }, 'D-1');
  assertRollupDimension(dims, 'device', 'mobile', { pageViews: expected.d1.deviceMobile }, 'D-1');
  assertRollupDimension(dims, 'device', 'bot', { pageViews: expected.d1.deviceBot }, 'D-1');
  log(`  pageViews=${main.daily.pageViews} visitorDays=${main.daily.visitorDays} post=${postViews} path=${pathViews} pathRows=${pathRows.length}`);

  // 4. D-91 历史行：没有任何地理证据，也没有显式 unavailable => unresolved。
  //    只凭「没有证据」推定「GeoIP 未配置」会把解析失败伪装成未部署。
  const oldest = await rollupSnapshot(pb, seed.d91);
  assert(oldest.daily, `D-91 ${seed.d91} has no daily row`);
  assert(oldest.daily.pageViews === expected.d91.pageViews, `D-91 pageViews=${oldest.daily.pageViews}, expected ${expected.d91.pageViews}`);
  assert(oldest.daily.visitorDays === expected.d91.visitorDays, `D-91 visitorDays=${oldest.daily.visitorDays}, expected ${expected.d91.visitorDays}`);
  assert(oldest.daily.geoResolved === expected.d91.geoResolved, `D-91 geoResolved=${oldest.daily.geoResolved}, expected ${expected.d91.geoResolved}`);
  assert(oldest.daily.geoUnavailable === expected.d91.geoUnavailable, `D-91 geoUnavailable=${oldest.daily.geoUnavailable}, expected ${expected.d91.geoUnavailable}`);
  assert(oldest.daily.geoUnresolved === expected.d91.geoUnresolved, `D-91 geoUnresolved=${oldest.daily.geoUnresolved}, expected ${expected.d91.geoUnresolved}`);
  const oldestDims = indexDimensions(oldest.dimensions);
  assertRollupDimension(oldestDims, 'post', 'unavailable', { pageViews: expected.d91.postUnavailable }, 'D-91');
  assertRollupDimension(oldestDims, 'path', '/legacy/bot', { pageViews: expected.d91.pathViews }, 'D-91');

  // 4b. D-3 模拟「地理解析整天异常」：整天 geo_status 为空 => 仍然 unresolved，
  //     绝不能被当作「GeoIP 未配置」；当天唯一显式 unavailable 的行才算未配置。
  const resolveThrew = await rollupSnapshot(pb, seed.d3);
  assert(resolveThrew.daily, `D-3 ${seed.d3} has no daily row`);
  assert(
    resolveThrew.daily.pageViews === expected.d3.pageViews,
    `D-3 pageViews=${resolveThrew.daily.pageViews}, expected ${expected.d3.pageViews}`,
  );
  assert(
    resolveThrew.daily.geoUnavailable === expected.d3.geoUnavailable,
    `D-3 geoUnavailable=${resolveThrew.daily.geoUnavailable}, expected ${expected.d3.geoUnavailable} (only explicit unavailable)`,
  );
  assert(
    resolveThrew.daily.geoUnresolved === expected.d3.geoUnresolved,
    `D-3 geoUnresolved=${resolveThrew.daily.geoUnresolved}, expected ${expected.d3.geoUnresolved} (empty geo_status must stay unresolved)`,
  );
  assert(resolveThrew.daily.geoResolved === 0, `D-3 geoResolved=${resolveThrew.daily.geoResolved}, expected 0`);
  log(
    `  D-3 resolve-exception day: pageViews=${resolveThrew.daily.pageViews}`
    + ` unavailable=${resolveThrew.daily.geoUnavailable} unresolved=${resolveThrew.daily.geoUnresolved}`,
  );

  // 4c. D-4 region 键必须是 country|规范 region：大小写/空白变体与中文写法各自合并。
  const regionDay = await rollupSnapshot(pb, seed.d4);
  assert(regionDay.daily, `D-4 ${seed.d4} has no daily row`);
  assert(regionDay.daily.pageViews === expected.d4.pageViews, `D-4 pageViews=${regionDay.daily.pageViews}, expected ${expected.d4.pageViews}`);
  assert(regionDay.daily.geoResolved === expected.d4.geoResolved, `D-4 geoResolved=${regionDay.daily.geoResolved}, expected ${expected.d4.geoResolved}`);
  assert(regionDay.daily.geoUnavailable === expected.d4.geoUnavailable, `D-4 geoUnavailable=${regionDay.daily.geoUnavailable}, expected ${expected.d4.geoUnavailable}`);
  assert(regionDay.daily.geoUnresolved === expected.d4.geoUnresolved, `D-4 geoUnresolved=${regionDay.daily.geoUnresolved}, expected ${expected.d4.geoUnresolved}`);
  const regionDims = indexDimensions(regionDay.dimensions);
  const regionRows = (regionDay.dimensions || []).filter((row) => row.dimension === 'region');
  assert(
    regionRows.length === expected.d4.regionRows,
    `D-4 region rows=${regionRows.length}, expected ${expected.d4.regionRows} (case/whitespace variants must collapse)`,
  );
  assertRollupDimension(regionDims, 'region', 'CN|beijing', { pageViews: expected.d4.regionBeijing, visitorDays: 3 }, 'D-4');
  assertRollupDimension(regionDims, 'region', 'CN|北京', { pageViews: expected.d4.regionCnChinese, visitorDays: 2 }, 'D-4');
  assertRollupDimension(regionDims, 'region', 'CN|unknown', { pageViews: expected.d4.regionCnUnknown }, 'D-4');
  assertRollupDimension(regionDims, 'region', 'unknown', { pageViews: expected.d4.regionUnknown }, 'D-4');
  assertRollupDimension(regionDims, 'country', 'CN', { pageViews: expected.d4.countryCn }, 'D-4');
  assertRollupDimension(regionDims, 'country', 'unknown', { pageViews: expected.d4.countryUnknown }, 'D-4');
  log(`  D-4 region keys=${JSON.stringify(regionRows.map((row) => row.key).sort())}`);

  // 5. raw / rollup 对账：同一批夹具里，已日结日的 raw 行数与 daily.page_views 相等，
  //    今天残日尚未出汇总行。
  const rawD1 = await rollupRaw(pb, 'hd1');
  const rawD2 = await rollupRaw(pb, 'hd2');
  const rawD3 = await rollupRaw(pb, 'h3');
  const rawD4 = await rollupRaw(pb, 'h4');
  const rawD91 = await rollupRaw(pb, 'h91');
  const rawToday = await rollupRaw(pb, 'htoday');
  assert(rawD1 === expected.d1.pageViews, `raw hd1 rows=${rawD1}, rollup D-1=${expected.d1.pageViews}`);
  assert(rawD2 === expected.d2.pageViews, `raw hd2 rows=${rawD2}, rollup D-2=${expected.d2.pageViews}`);
  assert(rawD3 === expected.d3.pageViews, `raw h3 rows=${rawD3}, rollup D-3=${expected.d3.pageViews}`);
  assert(rawD4 === expected.d4.pageViews, `raw h4 rows=${rawD4}, rollup D-4=${expected.d4.pageViews}`);
  assert(rawD91 === expected.d91.pageViews, `raw h91 rows=${rawD91}, rollup D-91=${expected.d91.pageViews}`);
  assert(rawToday === 1, `raw htoday rows=${rawToday}`);
  let dailySum = 0;
  for (const row of dailyRows) dailySum += Number(row.pageViews);
  const rawFinalized = rawD1 + rawD2 + rawD3 + rawD4 + rawD91;
  assert(
    dailySum === rawFinalized,
    `sum(daily)=${dailySum} != raw rows in finalized days (${rawFinalized})`,
  );

  // 6. 重复执行必须整体替换，不是 +=；第二次 backfill 必须是 0 天。
  log('[rollup] finalize is idempotent (replace, not accumulate)');
  const beforeRepeat = await rollupSnapshot(pb, seed.yesterday);
  const finalizeFirst = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.yesterday)}`);
  assert(finalizeFirst.status === 200, `finalize returned ${brief(finalizeFirst)}`);
  const finalizeSecond = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.yesterday)}`);
  assert(finalizeSecond.status === 200, `second finalize returned ${brief(finalizeSecond)}`);
  const afterRepeat = await rollupSnapshot(pb, seed.yesterday);
  assert(
    JSON.stringify(afterRepeat.daily) === JSON.stringify(beforeRepeat.daily),
    `repeated finalize changed the daily row: before=${JSON.stringify(beforeRepeat.daily)} after=${JSON.stringify(afterRepeat.daily)}`,
  );
  assert(
    JSON.stringify(afterRepeat.dimensions) === JSON.stringify(beforeRepeat.dimensions),
    'repeated finalize changed the dimension rows',
  );
  assert(
    afterRepeat.meta.last_finalized_day === seed.yesterday,
    `repeated finalize moved the watermark to ${JSON.stringify(afterRepeat.meta.last_finalized_day)}`,
  );
  const backfillAgain = await request(pb, 'POST', `/api/test/analytics-rollup/backfill?nowMs=${encodeURIComponent(nowMs)}`);
  assert(backfillAgain.status === 200, `second backfill returned ${brief(backfillAgain)}`);
  assert(
    backfillAgain.body.result.finalized === 0,
    `second backfill finalized ${backfillAgain.body.result.finalized} day(s), expected 0`,
  );
  const dailyAgain = await request(pb, 'GET', '/api/test/analytics-rollup/daily');
  assert(
    JSON.stringify((dailyAgain.body || {}).rows) === JSON.stringify(dailyRows),
    'second backfill changed the daily rows',
  );

  // 6b. 清理前的保护：水位必须覆盖数据源起点，且「最后日结日」必须真的有一行
  //     汇总。任一缺失都不得删除原始行，否则未汇总的原始事件会被永久丢掉。
  log('[rollup] retention refuses to run without a verifiable finalized source');
  const lowWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=${encodeURIComponent(seed.d91)}&source=${encodeURIComponent(seed.yesterday)}`,
  );
  assert(lowWatermark.status === 200, `meta rewind returned ${brief(lowWatermark)}`);
  const blockedByWatermark = await request(pb, 'POST', `/api/test/analytics-rollup/retention?nowMs=${encodeURIComponent(nowMs)}`);
  assert(blockedByWatermark.status === 400, `retention must refuse watermark < source_min_day, got ${brief(blockedByWatermark)}`);
  assert(
    (blockedByWatermark.body || {}).rollupCode === 'RETENTION_WATERMARK_BEFORE_SOURCE',
    `retention watermark guard code=${JSON.stringify((blockedByWatermark.body || {}).rollupCode)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === rawD91, 'guarded retention deleted raw rows while the watermark was below source_min_day');

  const restoreWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=${encodeURIComponent(seed.yesterday)}&source=${encodeURIComponent(seed.d91)}`,
  );
  assert(restoreWatermark.status === 200, `meta restore returned ${brief(restoreWatermark)}`);

  // 最后日结日的汇总行缺失时，同样一行原始数据都不许删。
  log('[rollup] retention refuses when the last finalized daily row is missing');
  const dropDaily = await request(pb, 'POST', `/api/test/analytics-rollup/delete-daily?day=${encodeURIComponent(seed.yesterday)}`);
  assert(dropDaily.status === 200, `delete-daily returned ${brief(dropDaily)}`);
  const blockedByDaily = await request(pb, 'POST', `/api/test/analytics-rollup/retention?nowMs=${encodeURIComponent(nowMs)}`);
  assert(blockedByDaily.status === 400, `retention must refuse a missing finalized daily row, got ${brief(blockedByDaily)}`);
  assert(
    (blockedByDaily.body || {}).rollupCode === 'RETENTION_DAILY_MISSING',
    `retention daily guard code=${JSON.stringify((blockedByDaily.body || {}).rollupCode)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === rawD91, 'guarded retention deleted raw rows while the finalized daily row was missing');
  const restoreDaily = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.yesterday)}`);
  assert(restoreDaily.status === 200, `restore finalize returned ${brief(restoreDaily)}`);
  const restored = await rollupSnapshot(pb, seed.yesterday);
  assert(
    JSON.stringify(restored.daily) === JSON.stringify(main.daily),
    `restoring the finalized daily row changed it: ${JSON.stringify(restored.daily)}`,
  );
  assert(
    JSON.stringify(restored.dimensions) === JSON.stringify(main.dimensions),
    'restoring the finalized daily row changed the dimension rows',
  );

  // 7. 保留清理只删 today-89 之前且 <= watermark 的原始事件，绝不碰汇总。
  log('[rollup] guarded retention deletes only finalized rows older than today-89');
  const retention = await rollupRetention(pb, nowMs);
  assert(retention.deleted === rawD91, `retention deleted ${retention.deleted} row(s), expected ${rawD91}`);
  assert((await rollupRaw(pb, 'h91')) === 0, 'finalized D-91 raw rows were not deleted');
  assert((await rollupRaw(pb, 'hd1')) === rawD1, 'retention deleted rows inside the 89-day window');
  assert(
    (await rollupSnapshot(pb, seed.d91)).daily.pageViews === expected.d91.pageViews,
    'retention deleted rollup rows',
  );
  const retentionAgain = await rollupRetention(pb, nowMs);
  assert(retentionAgain.deleted === 0, `second retention deleted ${retentionAgain.deleted} row(s)`);

  // 7b. 已日结且原始行已被清理的历史日：空源重建会把真实浏览改成 0，
  //     必须拒绝（REBUILD_SOURCE_MISSING），且 daily / dimensions / 水位都不变。
  log('[rollup] finalized history with cleaned raw rows is protected from rebuild');
  const beforeRebuild = await rollupSnapshot(pb, seed.d91);
  const rebuild = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.d91)}`);
  assert(rebuild.status === 400, `finalize of a cleaned history day must be refused, got ${brief(rebuild)}`);
  assert(
    (rebuild.body || {}).rollupCode === 'REBUILD_SOURCE_MISSING',
    `refused rebuild code=${JSON.stringify((rebuild.body || {}).rollupCode)}`,
  );
  const rebuildText = JSON.stringify(rebuild.body || {});
  assert(rebuildText.indexOf('SQLITE') === -1, `refused rebuild leaked internal SQL text: ${rebuildText.slice(0, 300)}`);
  const afterRebuild = await rollupSnapshot(pb, seed.d91);
  assert(
    JSON.stringify(afterRebuild.daily) === JSON.stringify(beforeRebuild.daily),
    'a refused rebuild changed the daily row',
  );
  assert(
    JSON.stringify(afterRebuild.dimensions) === JSON.stringify(beforeRebuild.dimensions),
    'a refused rebuild changed the dimension rows',
  );
  assert(
    afterRebuild.meta.last_finalized_day === seed.yesterday,
    `a refused rebuild moved the watermark to ${JSON.stringify(afterRebuild.meta.last_finalized_day)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 0, 'a refused rebuild recreated raw rows');

  // 合法的「已日结零浏览日」重跑是幂等的：既有 daily=0 且没有维度行，不拒绝。
  const zeroRerun = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.d90)}`);
  assert(zeroRerun.status === 200, `zero-day rerun returned ${brief(zeroRerun)}`);
  const zeroAfter = await rollupSnapshot(pb, seed.d90);
  assert(
    zeroAfter.daily && zeroAfter.daily.pageViews === 0 && zeroAfter.dimensions.length === 0,
    'zero-day rerun wrote data for a confirmed zero-browse day',
  );
  assert(zeroAfter.meta.last_finalized_day === seed.yesterday, 'zero-day rerun moved the watermark');

  // 早于 source_min_day 的「伪零日」必须拒绝：没有原始数据覆盖这一天，
  // 写 0 会把「无数据」伪装成「确认零浏览」。
  const fakeZero = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.d92)}`);
  assert(fakeZero.status === 400, `finalize before source_min_day must be refused, got ${brief(fakeZero)}`);
  assert(
    (fakeZero.body || {}).rollupCode === 'SOURCE_BEFORE_MIN_DAY',
    `fake zero day code=${JSON.stringify((fakeZero.body || {}).rollupCode)}`,
  );
  assert((await rollupSnapshot(pb, seed.d92)).daily === null, 'a rejected fake zero day wrote a daily row');

  // 8. 水位不得跳过缺口：手动回拨到 D-91 后直接日结 D-2 不能把水位推过去。
  log('[rollup] watermark never jumps a gap');
  const rewind = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=${encodeURIComponent(seed.d91)}&source=${encodeURIComponent(seed.d91)}`,
  );
  assert(rewind.status === 200, `meta rewind returned ${brief(rewind)}`);
  const gapFinalize = await request(pb, 'POST', `/api/test/analytics-rollup/finalize?day=${encodeURIComponent(seed.d2)}`);
  assert(gapFinalize.status === 200, `gap finalize returned ${brief(gapFinalize)}`);
  const gapMeta = await rollupSnapshot(pb, seed.d2);
  assert(
    gapMeta.meta.last_finalized_day === seed.d91,
    `watermark jumped across a gap to ${JSON.stringify(gapMeta.meta.last_finalized_day)}`,
  );

  // 9. Task 3 调度契约（真实 PB，行为层）：旧 stats_lib 清理入口必须有水位保护；
  //    新 pipeline 先回填再清理、重入 skip、失败释放锁（全局 finally）。
  log('[rollup] reseed-oldest is anchored to the seeded day (never Date.now())');
  // 缺失 day 必须 400 且不产生/删除任何原始行：路由不得用墙钟重算 today-91。
  const reseedMissingDay = await request(pb, 'POST', '/api/test/analytics-rollup/reseed-oldest');
  assert(
    reseedMissingDay.status === 400,
    `reseed-oldest without day must be refused, got ${brief(reseedMissingDay)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 0, 'a day-less reseed-oldest still inserted raw rows');
  // 格式合法但日历上不存在（2026-02-31）同样 400，不能静默滚到别的自然日。
  const reseedBadDay = await request(
    pb,
    'POST',
    '/api/test/analytics-rollup/reseed-oldest?day=2026-02-31',
  );
  assert(
    reseedBadDay.status === 400,
    `reseed-oldest with a non-existent calendar day must be refused, got ${brief(reseedBadDay)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 0, 'an invalid reseed-oldest request still inserted raw rows');
  const reseed = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/reseed-oldest?day=${encodeURIComponent(seed.d91)}`,
  );
  assert(reseed.status === 200, `reseed-oldest returned ${brief(reseed)}`);
  assert(
    (reseed.body || {}).day === seed.d91,
    `reseed-oldest anchored to ${JSON.stringify((reseed.body || {}).day)}, expected ${seed.d91}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 2, 'reseed-oldest did not create two old raw rows');
  log('[rollup] legacy stats_lib cleanup refuses to delete raw rows without a finalized watermark');
  const clearWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=&source=${encodeURIComponent(seed.d91)}`,
  );
  assert(clearWatermark.status === 200, `meta clear returned ${brief(clearWatermark)}`);
  const legacyNoWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/legacy-retention?nowMs=${encodeURIComponent(nowMs)}`,
  );
  assert(legacyNoWatermark.status === 200, `legacy retention returned ${brief(legacyNoWatermark)}`);
  const legacyNoWatermarkResult = (legacyNoWatermark.body || {}).result || {};
  assert(
    legacyNoWatermarkResult.deleted === 0,
    `legacy retention deleted ${legacyNoWatermarkResult.deleted} row(s) without a watermark`,
  );
  assert(
    legacyNoWatermarkResult.skipped === 'NO_WATERMARK',
    `legacy retention skip=${JSON.stringify(legacyNoWatermarkResult.skipped)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 2, 'legacy retention deleted raw rows without a finalized watermark');

  log('[rollup] legacy stats_lib cleanup refuses when the watermark is below source_min_day');
  const badWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=${encodeURIComponent(seed.d91)}&source=${encodeURIComponent(seed.yesterday)}`,
  );
  assert(badWatermark.status === 200, `meta bad watermark returned ${brief(badWatermark)}`);
  const legacyBlocked = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/legacy-retention?nowMs=${encodeURIComponent(nowMs)}`,
  );
  assert(legacyBlocked.status === 200, `blocked legacy retention returned ${brief(legacyBlocked)}`);
  const legacyBlockedResult = (legacyBlocked.body || {}).result || {};
  assert(legacyBlockedResult.deleted === 0, `blocked legacy retention deleted ${legacyBlockedResult.deleted} row(s)`);
  assert(
    legacyBlockedResult.skipped === 'GUARD_BLOCKED',
    `blocked legacy retention skip=${JSON.stringify(legacyBlockedResult.skipped)}`,
  );
  assert((await rollupRaw(pb, 'h91')) === 2, 'blocked legacy retention deleted raw rows');

  // 回到干净水位：pipeline 必须从空水位回填 D-91..D-1，再删掉已日结的 D-91。
  const resetWatermark = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/meta?last=&source=${encodeURIComponent(seed.d91)}`,
  );
  assert(resetWatermark.status === 200, `meta reset returned ${brief(resetWatermark)}`);

  log('[rollup] cron pipeline releases the lock after a failed backfill and runs no cleanup');
  const failPipeline = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/fail?day=${encodeURIComponent(seed.d91)}&enabled=1`,
  );
  assert(failPipeline.status === 200, `fail toggle returned ${brief(failPipeline)}`);
  const failedRun = await request(pb, 'POST', `/api/test/analytics-rollup/cron?nowMs=${encodeURIComponent(nowMs)}`);
  assert(failedRun.status === 200, `cron run (forced failure) returned ${brief(failedRun)}`);
  const failedRunBody = failedRun.body || {};
  assert(
    failedRunBody.result && failedRunBody.result.ok === false,
    'a failed backfill must be reported as ok=false',
  );
  assert(
    failedRunBody.result.code === 'ROLLUP_TX_FAILED',
    `failed pipeline code=${JSON.stringify(failedRunBody.result.code)}`,
  );
  assert(failedRunBody.lockedAfter === false, 'the in-process lock was not released after a failed run');
  assert((await rollupRaw(pb, 'h91')) === 2, 'a run whose backfill failed still cleaned raw rows');
  const metaAfterFailure = await rollupSnapshot(pb, seed.yesterday);
  assert(
    metaAfterFailure.meta.last_finalized_day === '',
    `failed run advanced the watermark to ${JSON.stringify(metaAfterFailure.meta.last_finalized_day)}`,
  );
  const clearForcedFailure = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/fail?day=${encodeURIComponent(seed.d91)}&enabled=0`,
  );
  assert(clearForcedFailure.status === 200, `fail disable returned ${brief(clearForcedFailure)}`);

  log('[rollup] cron pipeline skips instead of running concurrently when the in-process lock is held');
  const overlapRun = await request(
    pb,
    'POST',
    `/api/test/analytics-rollup/cron?forceLocked=1&nowMs=${encodeURIComponent(nowMs)}`,
  );
  assert(overlapRun.status === 200, `cron run (overlap) returned ${brief(overlapRun)}`);
  const overlapBody = overlapRun.body || {};
  assert(
    overlapBody.result && overlapBody.result.skipped === 'OVERLAP',
    `overlap run skipped=${JSON.stringify(overlapBody.result && overlapBody.result.skipped)}`,
  );
  assert(
    overlapBody.result.backfill === null && overlapBody.result.retention === null,
    'overlap run still executed backfill/cleanup',
  );
  assert(overlapBody.lockedAfter === true, 'a skipped run must not release the lock it did not own');
  assert((await rollupRaw(pb, 'h91')) === 2, 'overlap run touched raw rows');

  log('[rollup] cron pipeline backfills first, then deletes only finalized raw rows');
  const cronRun = await request(pb, 'POST', `/api/test/analytics-rollup/cron?nowMs=${encodeURIComponent(nowMs)}`);
  assert(cronRun.status === 200, `cron run returned ${brief(cronRun)}`);
  const cronBody = cronRun.body || {};
  const cronResult = cronBody.result || {};
  assert(cronResult.ok === true, `cron pipeline failed: ${JSON.stringify(cronResult.code || cronResult)}`);
  assert(
    cronResult.backfill && cronResult.backfill.finalized === 91,
    `cron backfilled ${JSON.stringify(cronResult.backfill && cronResult.backfill.finalized)} day(s), expected 91`,
  );
  assert(
    cronResult.backfill.last_finalized_day === seed.yesterday,
    `cron watermark=${JSON.stringify(cronResult.backfill.last_finalized_day)}`,
  );
  assert(
    cronResult.retention && cronResult.retention.deleted === 2,
    `cron retention deleted ${JSON.stringify(cronResult.retention && cronResult.retention.deleted)} row(s), expected 2`,
  );
  assert(cronBody.lockedAfter === false, 'the in-process lock was not released after a successful run');
  assert((await rollupRaw(pb, 'h91')) === 0, 'finalized old raw rows were not cleaned after the backfill');
  assert((await rollupRaw(pb, 'hd1')) === rawD1, 'cron retention deleted raw rows inside the 89-day window');

  const cronRunAgain = await request(pb, 'POST', `/api/test/analytics-rollup/cron?nowMs=${encodeURIComponent(nowMs)}`);
  assert(cronRunAgain.status === 200, `second cron run returned ${brief(cronRunAgain)}`);
  const secondResult = (cronRunAgain.body || {}).result || {};
  assert(secondResult.ok === true, 'the second cron run failed');
  assert(
    secondResult.backfill && secondResult.backfill.finalized === 0,
    'the second cron run re-finalized already finalized days',
  );
  assert(
    secondResult.retention && secondResult.retention.deleted === 0,
    'the second cron run deleted more rows',
  );

  log('[rollup] PASS');
}

// ---------------------------------------------------------------- analysis API 套件（Task 4）

// 固定 UA：step-up 校验把 User-Agent 纳入 HMAC 绑定，所以这里必须与夹具
// 生成凭证时使用的值逐字一致。
const API_UA = 'AnalyticsApiUA/1.0';

// 与 pb_hooks/lib/analytics_time.js 相同的「上海自然日」平移：把 day 当作
// UTC 日期做 ±N 天算术（+08:00 无 DST，两个口径完全等价）。
function shiftDayLocal(day, amount) {
  const [year, month, date] = String(day).split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, date) + amount * 86400000);
  const pad = (value) => (value < 10 ? `0${value}` : String(value));
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

function ratioClose(value, ratio, label) {
  const expected = ratio.numerator / ratio.denominator;
  assert(
    typeof value === 'number' && Number.isFinite(value),
    `${label} must be a finite number, got ${JSON.stringify(value)}`,
  );
  assert(
    Math.abs(value - expected) < 1e-9,
    `${label}=${value}, expected ${ratio.numerator}/${ratio.denominator}=${expected}`,
  );
}

function apiJson(res, label) {
  assert(res && res.status === 200, `${label} returned ${brief(res)}`);
  assert(res.body && typeof res.body === 'object', `${label} did not return a JSON object`);
  return res.body;
}

function apiError(res, status, code, label) {
  assert(res && res.status === status, `${label} expected ${status}, got ${brief(res)}`);
  const text = JSON.stringify(res.body || {}) + String(res.rawText || '');
  assert(
    text.indexOf(code) !== -1,
    `${label} expected code ${code}, got ${text.slice(0, 300)}`,
  );
}

// 公开 DTO 不得出现城市/省/访问者标识。
function assertPublicDtoSafe(body, label) {
  const text = JSON.stringify(body);
  const forbidden = ['"city"', '"region"', '"visitor_hash"', '"visitorHash"', 'beijing', 'california'];
  for (const needle of forbidden) {
    assert(text.indexOf(needle) === -1, `${label} leaked ${needle}: ${text.slice(0, 400)}`);
  }
}

function withoutGeneratedAt(body) {
  const clone = JSON.parse(JSON.stringify(body));
  if (clone.meta) delete clone.meta.generatedAt;
  return clone;
}

async function apiCall(pb, pathAndQuery, options = {}) {
  const headers = { 'User-Agent': API_UA, ...(options.headers || {}) };
  if (options.token) headers.Authorization = options.token;
  if (options.stepUp) {
    headers['X-Admin-Step-Up'] = options.stepUp.credential;
    headers['X-Admin-Session'] = options.stepUp.clientSession;
    headers['X-Browser-Fingerprint'] = options.stepUp.fingerprint;
    headers['X-Auth-Client-Time'] = new Date().toISOString();
    headers['X-Requested-With'] = 'XMLHttpRequest';
  }
  return http(pb.base, 'GET', pathAndQuery, { headers, timeoutMs: options.timeoutMs || 120000 });
}

// Task 4 真实 PB 套件：统一分析接口的 raw/rollup 矩阵、公开隐私、step-up 权限
// 与有界 CSV。期望值全部来自夹具返回的常量（种子可手算），绝不反向调用被测
// 接口推算期望。
async function runAnalyticsApiFlow(pb) {
  log('\n[api] fixture setup (deterministic seed + real backfill)');
  const setupRes = await request(pb, 'POST', '/api/test/analytics-api/setup');
  const seed = apiJson(setupRes, 'analytics api fixture setup');
  assert(seed.ok === true, 'analytics api fixture setup did not return ok=true');
  const expected = seed.expected || {};
  const posts = seed.posts || {};
  const auth = seed.auth || {};
  const binding = seed.binding || {};
  const today = seed.today;
  const d10 = seed.d10;
  log(`  today=${today} d10=${d10} d89=${seed.d89} d150=${seed.d150}`);

  function stepUpOf(credential) {
    return {
      credential,
      clientSession: binding.clientSession,
      fingerprint: binding.fingerprint,
    };
  }
  const adminStepUp = stepUpOf(auth.stepUp.admin);
  const superAdminStepUp = stepUpOf(auth.stepUp.superAdmin);

  // ---------------------------------------------------------------- 30d 无筛选
  log('[api] 30d overview: rollup full days + today raw, no double count');
  const overview30Res = await apiCall(pb, '/api/analytics/overview?range=30d');
  const overview30 = apiJson(overview30Res, '30d overview');
  // 2026-11-27 独立审查修复：分析响应一律 private,no-store，并按鉴权头区分缓存。
  const overviewCacheControl = String(overview30Res.headers.get('cache-control') || '');
  assert(overviewCacheControl.indexOf('no-store') !== -1, `overview cache-control=${overviewCacheControl} (must be no-store)`);
  assert(overviewCacheControl.indexOf('private') !== -1, `overview cache-control=${overviewCacheControl} (must be private)`);
  const overviewVary = String(overview30Res.headers.get('vary') || '');
  assert(overviewVary.indexOf('Authorization') !== -1, `overview Vary=${overviewVary} (must include Authorization)`);
  assert(overviewVary.indexOf('X-Admin-Step-Up') !== -1, `overview Vary=${overviewVary} (must include X-Admin-Step-Up)`);
  const e30 = expected.range30d;
  assert(overview30.meta.range === '30d', `30d meta.range=${overview30.meta.range}`);
  assert(overview30.coverage.mode === 'mixed-daily', `30d coverage.mode=${overview30.coverage.mode}`);
  assert(overview30.coverage.detail === 'available', `30d coverage.detail=${overview30.coverage.detail}`);
  assert(overview30.coverage.partial === false, '30d coverage.partial must be false for a fully covered window');
  assert(
    Array.isArray(overview30.coverage.missingDays) && overview30.coverage.missingDays.length === 0,
    `30d missingDays=${JSON.stringify(overview30.coverage.missingDays)}`,
  );
  assert(overview30.coverage.timezone === 'Asia/Shanghai', `30d timezone=${overview30.coverage.timezone}`);
  assert(overview30.coverage.rawFromDay === seed.d89, `rawFromDay=${overview30.coverage.rawFromDay}, expected ${seed.d89}`);
  assert(overview30.coverage.lastFinalizedDay === seed.yesterday, `lastFinalizedDay=${overview30.coverage.lastFinalizedDay}`);
  assert(overview30.coverage.sourceMinDay === seed.d150, `sourceMinDay=${overview30.coverage.sourceMinDay}`);
  assert(overview30.coverage.coveredDays === e30.coveredDays, `coveredDays=${overview30.coverage.coveredDays}, expected ${e30.coveredDays}`);
  assert(overview30.metrics.pageViews === e30.pageViews, `30d pageViews=${overview30.metrics.pageViews}, expected ${e30.pageViews}`);
  assert(overview30.metrics.visitorDays === e30.visitorDays, `30d visitorDays=${overview30.metrics.visitorDays}, expected ${e30.visitorDays}`);
  assert(overview30.metrics.todayPartial === e30.todayPartial, `30d todayPartial=${overview30.metrics.todayPartial}, expected ${e30.todayPartial}`);
  ratioClose(overview30.metrics.averageDaily, e30.averageDaily, '30d averageDaily');
  ratioClose(overview30.metrics.completeDayAverage, e30.completeDayAverage, '30d completeDayAverage');
  ratioClose(overview30.metrics.coveredDayAverage, e30.averageDaily, '30d coveredDayAverage');
  assert(overview30.metrics.interactions === e30.interactions, `30d interactions=${overview30.metrics.interactions}, expected ${e30.interactions}`);
  assert(overview30.availability.interactions === true, '30d availability.interactions must be true');
  assert(overview30.availability.views === true, '30d availability.views must be true');
  assert(overview30.availability.geo === true, '30d availability.geo must be true');
  assert(overview30.geo.status === e30.geoStatus, `30d geo.status=${overview30.geo.status}, expected ${e30.geoStatus}`);
  assert(
    JSON.stringify(overview30.countries) === JSON.stringify(e30.countries),
    `30d countries=${JSON.stringify(overview30.countries)}, expected ${JSON.stringify(e30.countries)}`,
  );
  assert(overview30.smallCountryCount === undefined, `public 30d overview must not expose smallCountryCount (got ${overview30.smallCountryCount})`);
  assert(overview30.hasSmallCountries === (e30.smallCountryCount > 0), `30d hasSmallCountries=${overview30.hasSmallCountries}, expected ${e30.smallCountryCount > 0}`);
  assert(overview30.topDevices === null, 'anonymous overview must not expose the device distribution');
  assert(Array.isArray(overview30.topPosts) && overview30.topPosts.length > 0, '30d topPosts is empty');
  assert(overview30.topPosts[0].key === e30.topPostKey, `30d topPosts[0].key=${overview30.topPosts[0].key}, expected ${e30.topPostKey}`);
  assert(overview30.topPosts[0].views === e30.topPostViews, `30d topPosts[0].views=${overview30.topPosts[0].views}, expected ${e30.topPostViews}`);
  assert(Array.isArray(overview30.topReferrers) && overview30.topReferrers[0].key === 'https://ref-a.example', `30d topReferrers[0]=${JSON.stringify(overview30.topReferrers && overview30.topReferrers[0])}`);
  assert(overview30.topReferrers[0].views === e30.referrerA, `30d topReferrers[0].views=${overview30.topReferrers[0].views}, expected ${e30.referrerA}`);
  assertPublicDtoSafe(overview30, '30d anonymous overview');

  // 序列：按日补零、零浏览日不计为缺失、今天单独标 partial。
  const series30 = overview30.series || [];
  assert(series30.length === 30, `30d series length=${series30.length}, expected 30`);
  assert(
    series30[0].bucket === shiftDayLocal(today, -29),
    `30d series[0].bucket=${series30[0].bucket}, expected ${shiftDayLocal(today, -29)}`,
  );
  let seriesSum = 0;
  for (const bucket of series30) seriesSum += Number(bucket.pageViews || 0);
  assert(seriesSum === e30.pageViews, `30d series sum=${seriesSum}, expected ${e30.pageViews}`);
  const d15 = series30.find((bucket) => Number(bucket.pageViews) === 0);
  assert(d15, '30d series must keep the finalized zero-view day as an explicit 0 bucket');
  assert(d15.complete === true, 'a finalized zero-view day must be marked complete');
  assert(d15.bucket === shiftDayLocal(today, -15), `zero day bucket=${d15.bucket}, expected ${shiftDayLocal(today, -15)}`);
  const todayBucket = series30.find((bucket) => bucket.bucket === today);
  assert(todayBucket, '30d series is missing today');
  assert(todayBucket.pageViews === e30.todayPartial, `today bucket pageViews=${todayBucket.pageViews}`);
  assert(todayBucket.complete === false, 'today must never be marked complete');

  // ---------------------------------------------------------------- 公开 detail=1
  log('[api] anonymous ?detail=1 stays on the public DTO (no region/city)');
  const overviewDetail = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d&detail=1&geo=1'),
    '30d overview detail=1',
  );
  assertPublicDtoSafe(overviewDetail, '30d anonymous detail=1 overview');
  assert(
    JSON.stringify(withoutGeneratedAt(overviewDetail)) === JSON.stringify(withoutGeneratedAt(overview30)),
    'anonymous ?detail=1 changed the public DTO',
  );
  assert(overviewDetail.topDevices === null, 'anonymous ?detail=1 must not expose topDevices');

  // ---------------------------------------------------------------- 非法参数
  log('[api] invalid range / filters fail closed with 400');
  apiError(await apiCall(pb, '/api/analytics/overview?range=999d'), 400, 'INVALID_RANGE', 'invalid range');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&country=CN'), 400, 'INVALID_FILTER', 'public country filter');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&region=CN%7Cbeijing'), 400, 'INVALID_FILTER', 'public region filter');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&device=mobile'), 400, 'INVALID_FILTER', 'public device filter');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&dimension=region'), 400, 'INVALID_FILTER', 'overview dimension');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&visitor_hash=abc'), 400, 'INVALID_FILTER', 'unknown filter key');
  apiError(await apiCall(pb, '/api/analytics/overview?range=30d&postId=p1&path=%2Fabout'), 400, 'INVALID_FILTER', 'postId+path conflict');
  // post 与 path 是互斥分区：维度 + 对方的筛选永远查不到行 → 规划层 400，而不是 0 行。
  apiError(
    await apiCall(pb, `/api/analytics/drilldown?range=30d&dimension=path&postId=${encodeURIComponent(posts.p1)}`, { token: auth.admin, stepUp: adminStepUp }),
    400,
    'INVALID_FILTER',
    'path dimension with a postId filter',
  );
  apiError(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&path=%2Fabout', { token: auth.admin, stepUp: adminStepUp }),
    400,
    'INVALID_FILTER',
    'post dimension with a path filter',
  );

  // ---------------------------------------------------------------- 90d / 1y / all
  log('[api] 90d overview: compare requested but unavailable, geo levels');
  const overview90 = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=90d&compare=1'),
    '90d overview',
  );
  const e90 = expected.range90d;
  assert(overview90.coverage.mode === 'mixed-daily', `90d coverage.mode=${overview90.coverage.mode}`);
  assert(overview90.metrics.pageViews === e90.pageViews, `90d pageViews=${overview90.metrics.pageViews}, expected ${e90.pageViews}`);
  assert(overview90.metrics.visitorDays === e90.visitorDays, `90d visitorDays=${overview90.metrics.visitorDays}, expected ${e90.visitorDays}`);
  ratioClose(overview90.metrics.completeDayAverage, e90.completeDayAverage, '90d completeDayAverage');
  assert(overview90.metrics.interactions === e90.interactions, `90d interactions=${overview90.metrics.interactions}, expected ${e90.interactions}`);
  assert(overview90.compare.available === false, '90d compare must never be available');
  assert(overview90.compare.baseline === null, '90d compare.baseline must be null');
  assert(overview90.compare.delta === null, '90d compare.delta must be null');
  assert(
    JSON.stringify(overview90.countries) === JSON.stringify(e90.countries),
    `90d countries=${JSON.stringify(overview90.countries)}, expected ${JSON.stringify(e90.countries)}`,
  );
  assert(overview90.smallCountryCount === undefined, `public 90d overview must not expose smallCountryCount (got ${overview90.smallCountryCount})`);
  assert(overview90.hasSmallCountries === (e90.smallCountryCount > 0), `90d hasSmallCountries=${overview90.hasSmallCountries}`);
  // 90d 的上周期必然越过 raw 保留边界：不能给出任何伪上一周期。
  assert(Array.isArray(overview90.previousSeries) && overview90.previousSeries.length === 0, `90d previousSeries=${JSON.stringify(overview90.previousSeries)} (must be empty)`);
  assert(overview90.compare.reason === 'RANGE_90D_NOT_COMPARABLE', `90d compare reason=${overview90.compare.reason}`);
  assert(overview90.meta.previous === null, '90d meta.previous must be null');

  log('[api] 1y overview: monthly rollup only, no raw queries');
  const overview1y = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=1y&compare=1'),
    '1y overview',
  );
  const e1y = expected.range1y;
  assert(overview1y.coverage.mode === 'rollup', `1y coverage.mode=${overview1y.coverage.mode}`);
  assert(overview1y.metrics.pageViews === e1y.pageViews, `1y pageViews=${overview1y.metrics.pageViews}, expected ${e1y.pageViews}`);
  assert(overview1y.metrics.visitorDays === e1y.visitorDays, `1y visitorDays=${overview1y.metrics.visitorDays}, expected ${e1y.visitorDays}`);
  assert(overview1y.coverage.coveredDays === e1y.coveredDays, `1y coveredDays=${overview1y.coverage.coveredDays}, expected ${e1y.coveredDays}`);
  assert(overview1y.coverage.partial === true, '1y coverage.partial must be true (window starts before source_min_day)');
  assert(overview1y.metrics.todayPartial === null, '1y todayPartial must be null (no raw queries)');
  ratioClose(overview1y.metrics.averageDaily, e1y.averageDaily, '1y averageDaily');
  ratioClose(overview1y.metrics.completeDayAverage, e1y.completeDayAverage, '1y completeDayAverage');
  assert(overview1y.metrics.interactions === e1y.interactions, `1y interactions=${overview1y.metrics.interactions}, expected ${e1y.interactions}`);
  assert(overview1y.compare.available === false, '1y compare must be unavailable');
  assert(
    JSON.stringify(overview1y.countries) === JSON.stringify(e1y.countries),
    `1y countries=${JSON.stringify(overview1y.countries)}, expected ${JSON.stringify(e1y.countries)}`,
  );
  assert(overview1y.smallCountryCount === undefined, `public 1y overview must not expose smallCountryCount (got ${overview1y.smallCountryCount})`);
  assert(overview1y.hasSmallCountries === (e1y.smallCountryCount > 0), `1y hasSmallCountries=${overview1y.hasSmallCountries}`);
  assert(overview1y.topPosts[0].key === posts.p1, `1y topPosts[0].key=${overview1y.topPosts[0].key}`);
  assert(overview1y.topPosts[0].views === e1y.topPostViews, `1y topPosts[0].views=${overview1y.topPosts[0].views}, expected ${e1y.topPostViews}`);
  let monthlySum = 0;
  for (const bucket of overview1y.series || []) {
    assert(/^\d{4}-\d{2}$/.test(bucket.bucket), `1y series bucket=${bucket.bucket} is not YYYY-MM`);
    monthlySum += Number(bucket.pageViews || 0);
  }
  assert(monthlySum === e1y.pageViews, `1y series sum=${monthlySum}, expected ${e1y.pageViews}`);
  // 1y 只提供按月汇总，不提供环比：上一周期必须为空（既不伪造 0，也不把月桶
  // 冒充成等长日序列）。月桶规则由 buildPreviousSeries 的纯函数测试单独锁定。
  assert(Array.isArray(overview1y.previousSeries) && overview1y.previousSeries.length === 0, `1y previousSeries=${JSON.stringify(overview1y.previousSeries)} (must be empty)`);
  assert(overview1y.compare.reason === 'RANGE_NOT_COMPARABLE', `1y compare reason=${overview1y.compare.reason}`);
  assert(overview1y.meta.previous === null, '1y meta.previous must be null');
  assertPublicDtoSafe(overview1y, '1y anonymous overview');

  log('[api] all overview: derived from source_min_day (never windowForRange(all))');
  const overviewAll = apiJson(await apiCall(pb, '/api/analytics/overview?range=all'), 'all overview');
  assert(overviewAll.coverage.mode === 'rollup', `all coverage.mode=${overviewAll.coverage.mode}`);
  assert(overviewAll.metrics.pageViews === e1y.pageViews, `all pageViews=${overviewAll.metrics.pageViews}, expected ${e1y.pageViews}`);
  assert(overviewAll.coverage.sourceMinDay === seed.d150, `all sourceMinDay=${overviewAll.coverage.sourceMinDay}`);
  assert(Array.isArray(overviewAll.previousSeries) && overviewAll.previousSeries.length === 0, 'all previousSeries must be empty');
  assert(overviewAll.meta.previous === null, 'all meta.previous must be null');

  // ---------------------------------------------------------------- CROSS_FILTER_REQUIRES_RAW
  log('[api] pre-raw cross filter returns CROSS_FILTER_REQUIRES_RAW without fake zeros');
  const cross1y = apiJson(
    await apiCall(pb, `/api/analytics/overview?range=1y&postId=${encodeURIComponent(posts.p1)}`),
    '1y filtered overview',
  );
  assert(cross1y.coverage.detail === 'CROSS_FILTER_REQUIRES_RAW', `1y filtered detail=${cross1y.coverage.detail}`);
  assert(cross1y.metrics.pageViews === null, `1y filtered pageViews=${JSON.stringify(cross1y.metrics.pageViews)} (must be null, not 0)`);
  assert(cross1y.metrics.visitorDays === null, '1y filtered visitorDays must be null');
  assert(Array.isArray(cross1y.series) && cross1y.series.length === 0, '1y filtered series must be empty');
  assert(Array.isArray(cross1y.topPosts) && cross1y.topPosts.length === 0, '1y filtered topPosts must be empty');
  assert(cross1y.availability.views === true, 'CROSS_FILTER_REQUIRES_RAW is a capability limit, not a module failure');
  const crossAll = apiJson(
    await apiCall(pb, `/api/analytics/overview?range=all&postId=${encodeURIComponent(posts.p1)}`),
    'all filtered overview',
  );
  assert(crossAll.coverage.detail === 'CROSS_FILTER_REQUIRES_RAW', `all filtered detail=${crossAll.coverage.detail}`);

  // ---------------------------------------------------------------- 鉴权矩阵
  log('[api] drilldown authorization matrix');
  const drillPath = '/api/analytics/drilldown?range=30d&dimension=country';
  apiError(await apiCall(pb, drillPath), 401, 'UNAUTHORIZED', 'anonymous drilldown');
  apiError(await apiCall(pb, drillPath, { token: auth.reader }), 403, 'ADMIN_STEP_UP_REQUIRED', 'reader drilldown');
  apiError(await apiCall(pb, drillPath, { token: auth.author }), 403, 'ADMIN_STEP_UP_REQUIRED', 'author drilldown');
  apiError(
    await apiCall(pb, drillPath, { token: auth.author, stepUp: stepUpOf(auth.stepUp.author) }),
    403,
    'ADMIN_STEP_UP_REQUIRED',
    'author with a step-up credential drilldown',
  );
  apiError(await apiCall(pb, drillPath, { token: auth.admin }), 403, 'ADMIN_STEP_UP_REQUIRED', 'admin token without step-up');
  apiError(
    await apiCall(pb, drillPath, { token: auth.admin, stepUp: { ...adminStepUp, fingerprint: 'changed-fingerprint' } }),
    403,
    'ADMIN_STEP_UP_REQUIRED',
    'admin step-up with a changed fingerprint',
  );
  apiError(
    await apiCall(pb, drillPath, { token: auth.unverifiedAdmin, stepUp: stepUpOf(auth.stepUp.unverifiedAdmin) }),
    403,
    'ADMIN_STEP_UP_REQUIRED',
    'unverified admin with a valid step-up',
  );
  const exportPath = '/api/analytics/export?range=30d&dimension=country';
  apiError(await apiCall(pb, exportPath), 401, 'UNAUTHORIZED', 'anonymous export');
  apiError(await apiCall(pb, exportPath, { token: auth.author }), 403, 'ADMIN_STEP_UP_REQUIRED', 'author export');
  apiError(await apiCall(pb, exportPath, { token: auth.admin }), 403, 'ADMIN_STEP_UP_REQUIRED', 'admin export without step-up');

  // ---------------------------------------------------------------- 下钻内容
  log('[api] 30d drilldown: exact aggregates, stable ordering, bounded pagination');
  const countryDrill = apiJson(
    await apiCall(pb, drillPath, { token: auth.admin, stepUp: adminStepUp }),
    '30d country drilldown',
  );
  const ec = expected.drilldown30d.country;
  assert(countryDrill.coverage.mode === 'raw', `drilldown coverage.mode=${countryDrill.coverage.mode}`);
  assert(countryDrill.metrics.pageViews === e30.pageViews, `drilldown pageViews=${countryDrill.metrics.pageViews}, expected ${e30.pageViews}`);
  assert(JSON.stringify(countryDrill.items.map((row) => row.key)) === JSON.stringify(ec.keys), `drilldown country keys=${JSON.stringify(countryDrill.items.map((row) => row.key))}`);
  assert(countryDrill.items[0].views === ec.CN, `CN views=${countryDrill.items[0].views}, expected ${ec.CN}`);
  assert(countryDrill.items[1].views === ec.US, `US views=${countryDrill.items[1].views}, expected ${ec.US}`);
  assert(countryDrill.items[2].views === ec.unknown, `unknown views=${countryDrill.items[2].views}, expected ${ec.unknown}`);
  assert(countryDrill.items[3].views === ec.DE, `DE views=${countryDrill.items[3].views}, expected ${ec.DE}`);
  assert(countryDrill.pagination.total === ec.total, `drilldown total=${countryDrill.pagination.total}, expected ${ec.total}`);
  assert(countryDrill.pagination.page === 1 && countryDrill.pagination.limit === 20, `drilldown pagination=${JSON.stringify(countryDrill.pagination)}`);
  assert(countryDrill.pagination.totalPages === 1, `drilldown totalPages=${countryDrill.pagination.totalPages}`);
  const drillText = JSON.stringify(countryDrill);
  for (const needle of ['visitor_hash', 'visitorHash', '"city"', '"ip"']) {
    assert(drillText.indexOf(needle) === -1, `drilldown leaked ${needle}`);
  }

  const pagedPage1 = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=1&limit=2', { token: auth.admin, stepUp: adminStepUp }),
    'drilldown page 1',
  );
  assert(JSON.stringify(pagedPage1.items.map((row) => row.key)) === JSON.stringify(['CN', 'US']), `page1 keys=${JSON.stringify(pagedPage1.items.map((row) => row.key))}`);
  assert(pagedPage1.pagination.totalPages === 2, `page1 totalPages=${pagedPage1.pagination.totalPages}`);
  const pagedPage2 = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=2&limit=2', { token: auth.admin, stepUp: adminStepUp }),
    'drilldown page 2',
  );
  assert(JSON.stringify(pagedPage2.items.map((row) => row.key)) === JSON.stringify(['unknown', 'DE']), `page2 keys=${JSON.stringify(pagedPage2.items.map((row) => row.key))}`);
  const pagedBeyond = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&page=99&limit=2', { token: auth.admin, stepUp: adminStepUp }),
    'drilldown page beyond',
  );
  assert(pagedBeyond.items.length === 0, 'a page beyond totalPages must return an empty items array');
  assert(pagedBeyond.pagination.total === ec.total, 'a page beyond totalPages must keep the pagination metadata');
  const clamped = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=country&limit=1000', { token: auth.admin, stepUp: adminStepUp }),
    'drilldown clamped limit',
  );
  assert(clamped.pagination.limit === 100, `limit clamp=${clamped.pagination.limit}, expected 100`);

  log('[api] 30d drilldown: post/path/device dimensions reconcile with post+path=total');
  const postDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post', { token: auth.admin, stepUp: adminStepUp }),
    '30d post drilldown',
  );
  const postRows = new Map(postDrill.items.map((row) => [row.key, row]));
  const p1Row = postRows.get(posts.p1);
  assert(p1Row, `post drilldown is missing ${posts.p1}`);
  assert(p1Row.views === e30.topPostViews, `P1 views=${p1Row.views}, expected ${e30.topPostViews}`);
  assert(p1Row.label === 'Fixture One', `P1 label=${JSON.stringify(p1Row.label)}`);
  const p2Row = postRows.get(posts.p2);
  const p3Row = postRows.get(posts.p3);
  assert(p2Row && p2Row.views === 1 && p2Row.label === posts.p2Title, `P2 row=${JSON.stringify(p2Row)}`);
  assert(p3Row && p3Row.views === 1 && p3Row.label === posts.p3Title, `P3 row=${JSON.stringify(p3Row)}`);
  const unavailableRow = postRows.get('unavailable');
  assert(unavailableRow, 'post drilldown is missing the unavailable bucket');
  assert(unavailableRow.views === 1, `unavailable views=${unavailableRow.views}`);
  assert(unavailableRow.label === posts.unavailableLabel, `unavailable label=${JSON.stringify(unavailableRow.label)}`);
  assert(JSON.stringify(postDrill).indexOf('Fixture Archived') === -1, 'an archived post title leaked into the post ranking');
  let postTotal = 0;
  for (const row of postDrill.items) postTotal += row.views;
  assert(postTotal === e30.postTotal, `post dimension total=${postTotal}, expected ${e30.postTotal}`);

  const pathDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=path', { token: auth.admin, stepUp: adminStepUp }),
    '30d path drilldown',
  );
  const ep = expected.drilldown30d.path;
  assert(JSON.stringify(pathDrill.items.map((row) => row.key)) === JSON.stringify(ep.keys), `path keys=${JSON.stringify(pathDrill.items.map((row) => row.key))}`);
  assert(pathDrill.items[0].views === ep.about && pathDrill.items[1].views === ep.x && pathDrill.items[2].views === ep.y, `path views=${JSON.stringify(pathDrill.items)}`);
  let pathTotal = 0;
  for (const row of pathDrill.items) pathTotal += row.views;
  assert(pathTotal === e30.pathTotal, `path dimension total=${pathTotal}, expected ${e30.pathTotal}`);
  assert(
    postTotal + pathTotal === e30.pageViews,
    `post+path=${postTotal + pathTotal} must equal the window total ${e30.pageViews} (no double counting)`,
  );

  const deviceDrill = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=device', { token: auth.admin, stepUp: adminStepUp }),
    '30d device drilldown',
  );
  const deviceRows = new Map(deviceDrill.items.map((row) => [row.key, row.views]));
  assert(deviceRows.get('mobile') === e30.deviceMobile, `mobile views=${deviceRows.get('mobile')}, expected ${e30.deviceMobile}`);
  assert(deviceRows.get('desktop') === e30.deviceDesktop, `desktop views=${deviceRows.get('desktop')}, expected ${e30.deviceDesktop}`);

  log('[api] 30d single country / cross post+country+device: raw query only');
  const countryFiltered = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&country=CN', { token: auth.admin, stepUp: adminStepUp }),
    '30d country-filtered drilldown',
  );
  assert(countryFiltered.coverage.mode === 'raw', `country-filtered mode=${countryFiltered.coverage.mode}`);
  assert(countryFiltered.metrics.pageViews === ec.CN, `country-filtered pageViews=${countryFiltered.metrics.pageViews}, expected ${ec.CN}`);
  let countryFilteredPostTotal = 0;
  for (const row of countryFiltered.items) countryFilteredPostTotal += row.views;
  assert(countryFilteredPostTotal <= ec.CN, 'a country filter must never exceed the country total');

  const crossDrill = apiJson(
    await apiCall(
      pb,
      `/api/analytics/drilldown?range=90d&dimension=post&postId=${encodeURIComponent(posts.p1)}&country=CN&device=mobile&compare=1`,
      { token: auth.admin, stepUp: adminStepUp },
    ),
    '90d cross-filter drilldown',
  );
  assert(crossDrill.coverage.mode === 'raw', `90d cross-filter mode=${crossDrill.coverage.mode}`);
  assert(crossDrill.compare.available === false, '90d cross-filter compare must be unavailable');
  assert(crossDrill.compare.reason === 'RANGE_90D_NOT_COMPARABLE', `90d cross-filter compare reason=${crossDrill.compare.reason}`);
  // 90d 交叉筛选的上周期必然越过 raw 保留边界：绝不返回伪造的上一周期序列。
  assert(Array.isArray(crossDrill.previousSeries) && crossDrill.previousSeries.length === 0, `90d cross-filter previousSeries=${JSON.stringify(crossDrill.previousSeries)} (must be empty)`);
  assert(crossDrill.meta.previous === null, '90d cross-filter meta.previous must be null');
  assert(crossDrill.metrics.pageViews === e90.crossPostCountryDevice, `90d cross-filter pageViews=${crossDrill.metrics.pageViews}, expected ${e90.crossPostCountryDevice}`);
  assert(crossDrill.items.length === 1 && crossDrill.items[0].key === posts.p1, `90d cross-filter items=${JSON.stringify(crossDrill.items)}`);
  assert(crossDrill.items[0].views === e90.crossPostCountryDevice, `90d cross-filter item views=${crossDrill.items[0].views}`);

  log('[api] 1y drilldown: POLICY_LIMITED without raw data');
  const limited = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=1y&dimension=country', { token: auth.admin, stepUp: adminStepUp }),
    '1y drilldown',
  );
  assert(limited.coverage.detail === 'POLICY_LIMITED', `1y drilldown detail=${limited.coverage.detail}`);
  assert(limited.coverage.mode === 'rollup', `1y drilldown mode=${limited.coverage.mode}`);
  assert(limited.items.length === 0, '1y drilldown must not return drilldown rows');
  assert(limited.pagination.total === 0, '1y drilldown pagination.total must be 0');
  assert(limited.metrics.pageViews === e1y.pageViews, `1y drilldown summary pageViews=${limited.metrics.pageViews}, expected ${e1y.pageViews}`);
  assert(limited.topDevices !== null, 'an admin drilldown response may expose the device distribution');

  // ---------------------------------------------------------------- 1y/all + filter
  log('[api] 1y/all with filters must require raw, never answer with unfiltered totals');
  const filteredLimited = apiJson(
    await apiCall(pb, `/api/analytics/drilldown?range=1y&dimension=country&postId=${encodeURIComponent(posts.p1)}`, { token: auth.admin, stepUp: adminStepUp }),
    '1y filtered drilldown',
  );
  assert(filteredLimited.coverage.detail === 'CROSS_FILTER_REQUIRES_RAW', `1y filtered drilldown detail=${filteredLimited.coverage.detail}`);
  assert(filteredLimited.coverage.mode === 'rollup', `1y filtered drilldown mode=${filteredLimited.coverage.mode}`);
  assert(filteredLimited.metrics.pageViews === null, `1y filtered drilldown pageViews=${JSON.stringify(filteredLimited.metrics.pageViews)} (must be null)`);
  assert(filteredLimited.metrics.visitorDays === null, '1y filtered drilldown visitorDays must be null');
  assert(filteredLimited.metrics.interactions === null, '1y filtered drilldown interactions must not be the unfiltered total');
  assert(filteredLimited.items.length === 0, '1y filtered drilldown must not return rows');
  assert(filteredLimited.pagination.total === 0, '1y filtered drilldown pagination.total must be 0');

  const filteredLimitedExport = await apiCall(
    pb,
    `/api/analytics/export?range=all&dimension=country&postId=${encodeURIComponent(posts.p1)}`,
    { token: auth.admin, stepUp: adminStepUp },
  );
  assert(filteredLimitedExport.status === 200, `all filtered export returned ${brief(filteredLimitedExport)}`);
  assert(String(filteredLimitedExport.headers.get('x-exported-rows')) === '0', `all filtered export X-Exported-Rows=${filteredLimitedExport.headers.get('x-exported-rows')}`);
  const filteredLimitedCsv = String(filteredLimitedExport.rawText || '');
  assert(filteredLimitedCsv.indexOf('detail=CROSS_FILTER_REQUIRES_RAW') !== -1, 'the filtered 1y/all export header must state CROSS_FILTER_REQUIRES_RAW');
  assert(
    filteredLimitedCsv.split(/\r?\n/).filter((line) => /^country,/.test(line)).length === 0,
    'the filtered 1y/all export must not emit rows',
  );

  // ---------------------------------------------------------------- 互动筛选口径
  log('[api] interactions are withheld for non-post filters instead of leaking the site total');
  const interactionsPath = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d&path=%2Fabout'),
    '30d path-filtered overview',
  );
  assert(interactionsPath.metrics.interactions === null, `path-filtered interactions=${JSON.stringify(interactionsPath.metrics.interactions)} (must be null)`);
  assert(interactionsPath.availability.interactions === false, 'path-filtered availability.interactions must be false');
  assert(
    typeof interactionsPath.metrics.pageViews === 'number' && interactionsPath.metrics.pageViews > 0,
    `path-filtered pageViews=${interactionsPath.metrics.pageViews} must stay a real filtered number`,
  );
  const interactionsReferrer = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d&referrerOrigin=https%3A%2F%2Fref-a.example'),
    '30d referrer-filtered overview',
  );
  assert(interactionsReferrer.metrics.interactions === null, 'referrer-filtered interactions must be null');
  assert(interactionsReferrer.availability.interactions === false, 'referrer-filtered availability.interactions must be false');
  const interactionsPost = apiJson(
    await apiCall(pb, `/api/analytics/overview?range=30d&postId=${encodeURIComponent(posts.p1)}`),
    '30d post-filtered overview',
  );
  assert(interactionsPost.metrics.interactions === e30.interactions, `post-filtered interactions=${interactionsPost.metrics.interactions}, expected ${e30.interactions}`);
  assert(interactionsPost.availability.interactions === true, 'a postId filter keeps interactions available');

  // ---------------------------------------------------------------- 缺失日
  log('[api] failed finalization day is reported as missingDays and never zero-filled');
  const dropped = apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/drop-day?day=${encodeURIComponent(d10)}`),
    'drop day',
  );
  assert(dropped.daily === 0 && dropped.dimensions === 0, `drop-day leftovers=${JSON.stringify(dropped)}`);
  const withGap = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d'), '30d overview with a gap');
  const em = expected.missingDay;
  assert(JSON.stringify(withGap.coverage.missingDays) === JSON.stringify([d10]), `missingDays=${JSON.stringify(withGap.coverage.missingDays)}`);
  assert(withGap.coverage.partial === true, 'a missing finalized day must mark coverage.partial');
  assert(withGap.metrics.pageViews === em.pageViews, `missing-day pageViews=${withGap.metrics.pageViews}, expected ${em.pageViews}`);
  assert(withGap.metrics.visitorDays === em.visitorDays, `missing-day visitorDays=${withGap.metrics.visitorDays}, expected ${em.visitorDays}`);
  ratioClose(withGap.metrics.completeDayAverage, em.completeDayAverage, 'missing-day completeDayAverage');
  assert(
    withGap.series.every((bucket) => bucket.bucket !== d10),
    'a missing day must not be replaced by a zero-filled series bucket',
  );

  log('[api] a missing current-window day disables compare instead of faking a delta');
  const gapCompare = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'),
    '30d compare with a current-window gap',
  );
  assert(
    gapCompare.compare.available === false,
    `compare with a current-window gap must be unavailable, got ${JSON.stringify(gapCompare.compare)}`,
  );
  assert(
    gapCompare.compare.baseline === null && gapCompare.compare.delta === null,
    'a current-window gap must not produce a baseline/delta',
  );
  assert(
    gapCompare.compare.reason === 'CURRENT_WINDOW_NOT_COVERED',
    `compare reason=${gapCompare.compare.reason}, expected CURRENT_WINDOW_NOT_COVERED`,
  );
  assert(
    Array.isArray(gapCompare.previousSeries) && gapCompare.previousSeries.length === 0,
    `previousSeries with a current-window gap=${JSON.stringify(gapCompare.previousSeries)} (must be empty)`,
  );
  const restored = apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/restore-day?day=${encodeURIComponent(d10)}`),
    'restore day',
  );
  assert(restored.result.page_views === em.views, `restored day views=${restored.result.page_views}, expected ${em.views}`);
  const afterRestore = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d'), '30d overview after restore');
  assert(afterRestore.metrics.pageViews === e30.pageViews, `after restore pageViews=${afterRestore.metrics.pageViews}, expected ${e30.pageViews}`);
  assert(afterRestore.coverage.missingDays.length === 0, 'the restored day must leave missingDays');

  // ---------------------------------------------------------------- 环比 + 上一周期序列
  log('[api] 30d compare uses complete days only on both sides');
  const compared = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'), '30d compare overview');
  assert(compared.compare.available === true, `30d compare availability=${JSON.stringify(compared.compare)}`);
  ratioClose(compared.compare.baseline, expected.compare30d.baseline, '30d compare baseline');
  ratioClose(compared.compare.delta, expected.compare30d.delta, '30d compare delta');

  // previousSeries：与 series 同形、紧邻当前窗口的等长「完整自然日」区间。
  // 30d 含今天 → 当前完整日 29 天（T-29..T-1），上一周期 = T-58..T-30（29 天，不含今天）。
  log('[api] previousSeries mirrors the adjacent equal-length complete-day window');
  const currentComplete = compared.series.filter((bucket) => bucket.complete !== false);
  assert(Array.isArray(compared.previousSeries), '30d previousSeries must be an array');
  const prev30 = compared.previousSeries;
  assert(currentComplete.length === 29, `30d complete-day segment=${currentComplete.length}, expected 29`);
  assert(prev30.length === currentComplete.length, `previousSeries length=${prev30.length}, expected ${currentComplete.length} (= current complete days)`);
  assert(prev30[0].bucket === shiftDayLocal(today, -58), `previousSeries[0]=${prev30[0].bucket}, expected ${shiftDayLocal(today, -58)}`);
  assert(prev30[prev30.length - 1].bucket === shiftDayLocal(today, -30), `previousSeries last=${prev30[prev30.length - 1].bucket}, expected ${shiftDayLocal(today, -30)}`);
  assert(prev30[prev30.length - 1].bucket < currentComplete[0].bucket, 'the previous period must end the day before the current complete segment starts');
  assert(prev30.every((bucket) => bucket.bucket !== today), 'previousSeries must never contain today');
  for (let i = 1; i < prev30.length; i++) {
    assert(prev30[i].bucket > prev30[i - 1].bucket, `previousSeries is not ascending at ${i}: ${prev30[i - 1].bucket} -> ${prev30[i].bucket}`);
  }
  let prevSum = 0;
  for (const bucket of prev30) {
    assert(typeof bucket.pageViews === 'number' && bucket.pageViews === 5, `previousSeries ${bucket.bucket} pageViews=${bucket.pageViews}, expected 5`);
    assert(typeof bucket.visitorDays === 'number' && bucket.visitorDays === 5, `previousSeries ${bucket.bucket} visitorDays=${bucket.visitorDays}, expected 5`);
    assert(bucket.complete === true, `previousSeries ${bucket.bucket} must be complete (finalized rollup day)`);
    prevSum += bucket.pageViews;
  }
  assert(prevSum === expected.compare30d.baseline.numerator, `previousSeries sum=${prevSum}, expected ${expected.compare30d.baseline.numerator}`);
  // baseline/delta 与 previousSeries 同源：baseline 必须等于同一序列的日均。
  ratioClose(compared.compare.baseline, { numerator: prevSum, denominator: prev30.length }, 'compare baseline vs previousSeries');
  assert(
    Math.abs(compared.compare.delta - (compared.metrics.completeDayAverage - compared.compare.baseline)) < 1e-9,
    `compare delta=${compared.compare.delta} must equal completeDayAverage-baseline`,
  );
  assert(compared.meta.previous !== null, '30d meta.previous must describe the comparable window');
  assert(compared.meta.previous.fromDay === prev30[0].bucket, `meta.previous.fromDay=${compared.meta.previous.fromDay}, expected ${prev30[0].bucket}`);
  assert(compared.meta.previous.toDay === prev30[prev30.length - 1].bucket, `meta.previous.toDay=${compared.meta.previous.toDay}, expected ${prev30[prev30.length - 1].bucket}`);

  log('[api] previousSeries keeps a finalized zero-view day instead of dropping it');
  // T-45 在上一周期内、当前 30d 窗口外：把它变成「已日结的真实零浏览日」。
  const zeroDay = shiftDayLocal(today, -45);
  const zeroed = apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/zero-day?day=${encodeURIComponent(zeroDay)}`),
    'zero a previous-window day',
  );
  assert(zeroed.backedUp === 5, `zero-day backedUp=${zeroed.backedUp}, expected the 5 seeded rows`);
  const afterZero = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'), '30d compare with a zero-view previous day');
  const zeroBucket = afterZero.previousSeries.find((bucket) => bucket.bucket === zeroDay);
  assert(zeroBucket, `previousSeries is missing the finalized zero-view day ${zeroDay}`);
  assert(zeroBucket.pageViews === 0 && zeroBucket.visitorDays === 0, `zero day counts=${JSON.stringify(zeroBucket)}, expected 0/0`);
  assert(zeroBucket.complete === true, 'a finalized zero-view day must be marked complete');
  assert(afterZero.previousSeries.length === 29, `previousSeries length=${afterZero.previousSeries.length}, expected 29`);
  assert(afterZero.metrics.pageViews === e30.pageViews, `the zeroed day is outside 30d: pageViews=${afterZero.metrics.pageViews}, expected ${e30.pageViews}`);
  ratioClose(afterZero.compare.baseline, { numerator: 140, denominator: 29 }, 'baseline with a zero-view previous day');
  ratioClose(afterZero.compare.delta, { numerator: 13, denominator: 29 }, 'delta with a zero-view previous day');
  const restoredZero = apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/restore-zero-day?day=${encodeURIComponent(zeroDay)}`),
    'restore the zeroed day',
  );
  assert(restoredZero.result.page_views === 5, `restored zero day views=${restoredZero.result.page_views}, expected 5`);
  const afterZeroRestore = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'), '30d compare after restoring the zero day');
  ratioClose(afterZeroRestore.compare.baseline, expected.compare30d.baseline, 'baseline after restoring the zero day');

  log('[api] a missing finalization day in the previous window disables compare without zero fill');
  const gapDay = shiftDayLocal(today, -40);
  apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/drop-day?day=${encodeURIComponent(gapDay)}`),
    'drop a previous-window finalization day',
  );
  const withPrevGap = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'), '30d compare with a previous-window gap');
  assert(withPrevGap.previousSeries.length === 0, `previousSeries must be empty when the previous window has a gap, got ${JSON.stringify(withPrevGap.previousSeries)}`);
  assert(withPrevGap.compare.available === false, `compare must be unavailable with a previous-window gap, got ${JSON.stringify(withPrevGap.compare)}`);
  assert(withPrevGap.compare.baseline === null && withPrevGap.compare.delta === null, 'a missing previous day must not produce a baseline/delta');
  assert(withPrevGap.compare.reason === 'PREVIOUS_WINDOW_NOT_COVERED', `compare reason=${withPrevGap.compare.reason}, expected PREVIOUS_WINDOW_NOT_COVERED`);
  assert(withPrevGap.meta.previous === null, 'meta.previous must not describe a window that produced no baseline');
  assert(withPrevGap.coverage.missingDays.length === 0, 'the previous-window gap must not be attributed to the current window');
  assert(withPrevGap.metrics.pageViews === e30.pageViews, `current window pageViews=${withPrevGap.metrics.pageViews}, expected ${e30.pageViews}`);
  assert(
    withPrevGap.previousSeries.every((bucket) => bucket.bucket !== gapDay),
    'a missing previous day must never be zero-filled into previousSeries',
  );
  apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/restore-day?day=${encodeURIComponent(gapDay)}`),
    'restore the previous-window gap day',
  );
  const afterGapRestore = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'), '30d compare after restoring the previous-window gap');
  ratioClose(afterGapRestore.compare.baseline, expected.compare30d.baseline, 'baseline after restoring the previous-window gap');
  assert(afterGapRestore.previousSeries.length === 29, `previousSeries length after restore=${afterGapRestore.previousSeries.length}, expected 29`);

  log('[api] 7d and filtered overviews expose the same previousSeries contract');
  const compare7 = apiJson(await apiCall(pb, '/api/analytics/overview?range=7d&compare=previous'), '7d compare overview');
  assert(compare7.previousSeries.length === 6, `7d previousSeries length=${compare7.previousSeries.length}, expected 6`);
  assert(compare7.previousSeries[0].bucket === shiftDayLocal(today, -12), `7d previousSeries[0]=${compare7.previousSeries[0].bucket}, expected ${shiftDayLocal(today, -12)}`);
  assert(compare7.previousSeries[5].bucket === shiftDayLocal(today, -7), `7d previousSeries last=${compare7.previousSeries[5].bucket}, expected ${shiftDayLocal(today, -7)}`);
  let prev7Sum = 0;
  for (const bucket of compare7.previousSeries) {
    assert(bucket.complete === true, `7d previousSeries ${bucket.bucket} must be complete`);
    prev7Sum += bucket.pageViews;
  }
  // T-7..T-12：i=7 多 2 行（P2/P3）、i=8 多 1 行（下架 P4）、i=10 多 7 行 → 40 次浏览。
  assert(prev7Sum === 40, `7d previousSeries sum=${prev7Sum}, expected 40`);
  ratioClose(compare7.compare.baseline, { numerator: prev7Sum, denominator: 6 }, '7d compare baseline vs previousSeries');
  // 公开合法筛选（postId）走 raw，但上一周期仍必须是等长、complete 的真实序列。
  const filteredCompare = apiJson(
    await apiCall(pb, `/api/analytics/overview?range=30d&compare=previous&postId=${encodeURIComponent(posts.p1)}`),
    '30d compare with a public post filter',
  );
  assert(filteredCompare.coverage.mode === 'raw', `filtered coverage.mode=${filteredCompare.coverage.mode}, expected raw`);
  assert(filteredCompare.previousSeries.length === 29, `filtered previousSeries length=${filteredCompare.previousSeries.length}, expected 29`);
  let filteredPrevSum = 0;
  for (const bucket of filteredCompare.previousSeries) {
    assert(bucket.complete === true, `filtered previousSeries ${bucket.bucket} must be complete (raw days are final inside retention)`);
    filteredPrevSum += bucket.pageViews;
  }
  // 每天 4 行属于 P1（a/b/c mobile + d desktop）→ 29 × 4 = 116。
  assert(filteredPrevSum === 116, `filtered previousSeries sum=${filteredPrevSum}, expected 116`);
  ratioClose(filteredCompare.compare.baseline, { numerator: filteredPrevSum, denominator: 29 }, 'filtered compare baseline vs previousSeries');

  // raw 模式：保留期内「过去的日子」原始记录就是该日终值，必须 complete=true，
  // 前端才能渲染上一周期的完整日；今天永远不是完整日。
  log('[api] raw series marks every covered past day complete and today partial');
  const filteredSeries = filteredCompare.series || [];
  let filteredCompleteDays = 0;
  for (const bucket of filteredSeries) {
    if (bucket.bucket === today) {
      assert(bucket.complete === false, 'today must never be complete inside a raw series');
      continue;
    }
    assert(bucket.complete === true, `raw series ${bucket.bucket} must be complete (raw is final inside retention)`);
    filteredCompleteDays += 1;
  }
  assert(filteredCompleteDays === 29, `raw series complete days=${filteredCompleteDays}, expected 29`);
  assert(
    filteredCompleteDays === filteredCompare.previousSeries.length,
    'raw current and previous complete-day counts must match',
  );

  // ---------------------------------------------------------------- 设备分布（author+）
  log('[api] author overview exposes the device distribution, reader does not');
  const authorOverview = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', { token: auth.author }), 'author overview');
  assert(Array.isArray(authorOverview.topDevices), 'author overview must expose topDevices');
  const authorDevices = new Map(authorOverview.topDevices.map((row) => [row.key, row.views]));
  assert(authorDevices.get('mobile') === e30.deviceMobile, `author mobile views=${authorDevices.get('mobile')}`);
  assert(authorDevices.get('desktop') === e30.deviceDesktop, `author desktop views=${authorDevices.get('desktop')}`);
  assertPublicDtoSafe(authorOverview, 'author overview');
  const readerOverview = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', { token: auth.reader }), 'reader overview');
  assert(readerOverview.topDevices === null, 'reader overview must not expose topDevices');
  const adminOverview = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', { token: auth.admin }), 'admin overview');
  assert(Array.isArray(adminOverview.topDevices), 'admin overview must expose topDevices');

  // ---------------------------------------------------------------- CSV 导出
  log('[api] bounded CSV export with definition headers and escaping');
  const exportRes = await apiCall(pb, '/api/analytics/export?range=30d&dimension=country', {
    token: auth.admin,
    stepUp: adminStepUp,
  });
  assert(exportRes.status === 200, `admin export returned ${brief(exportRes)}`);
  const contentType = String(exportRes.headers.get('content-type') || '');
  assert(contentType.indexOf('text/csv') !== -1, `export content-type=${contentType}`);
  assert(
    String(exportRes.headers.get('x-exported-rows')) === String(expected.export.countryRows),
    `export X-Exported-Rows=${exportRes.headers.get('x-exported-rows')}, expected ${expected.export.countryRows}`,
  );
  assert(String(exportRes.headers.get('x-truncated')) === 'false', `export X-Truncated=${exportRes.headers.get('x-truncated')}`);
  assert(
    String(exportRes.headers.get('content-disposition') || '').indexOf('attachment') !== -1,
    `export content-disposition=${exportRes.headers.get('content-disposition')}`,
  );
  assert(String(exportRes.headers.get('cache-control') || '').indexOf('no-store') !== -1, 'export must not be cacheable');
  const csv = String(exportRes.rawText || '');
  for (const needle of ['range,30d', 'timezone,Asia/Shanghai', 'definition,', 'generatedAt,', 'filters,']) {
    assert(csv.indexOf(needle) !== -1, `export header is missing ${needle}: ${csv.slice(0, 400)}`);
  }
  assert(csv.indexOf('dimension,key,label,views,visitorDays') !== -1, 'export is missing the data header row');
  // CSV 行分隔是 CRLF：逐行断言前必须去掉行尾 \r（单元格内换行不在此列）。
  const csvLines = csv.split(/\r?\n/).map((line) => line.replace(/\r$/, ''));
  const dataLines = csvLines.filter((line) => /^country,/.test(line));
  assert(dataLines.length === expected.export.countryRows, `export data rows=${dataLines.length}, expected ${expected.export.countryRows}`);
  // CN 的 visitorDays 是 123：同一访客当天访问两个 CN 页面，按日去重后少 1。
  assert(dataLines[0] === 'country,CN,CN,124,123', `export first row=${JSON.stringify(dataLines[0])}`);
  assert(dataLines[1] === 'country,US,US,28,28', `export second row=${JSON.stringify(dataLines[1])}`);
  for (const needle of ['city', 'visitor_hash', 'beijing', 'california', 'AnalyticsApiUA']) {
    assert(csv.indexOf(needle) === -1, `export leaked ${needle}`);
  }

  log('[api] CSV formula injection and quote/newline escaping');
  const postExport = await apiCall(pb, '/api/analytics/export?range=30d&dimension=post', {
    token: auth.admin,
    stepUp: adminStepUp,
  });
  assert(postExport.status === 200, `post export returned ${brief(postExport)}`);
  const postCsv = String(postExport.rawText || '');
  assert(
    postCsv.indexOf(`"'=SUM(1,2) ""quoted"""`) !== -1,
    `formula cell was not escaped: ${postCsv.slice(0, 600)}`,
  );
  assert(postCsv.indexOf('"line1\nline2"') !== -1, `newline cell was not quoted: ${postCsv.slice(0, 600)}`);
  assert(postCsv.indexOf('Fixture One') !== -1, 'the published post title is missing from the export');
  for (const line of postCsv.split('\n')) {
    assert(!/^[=+\-@]/.test(line), `export produced a formula-leading line: ${JSON.stringify(line.slice(0, 80))}`);
  }

  log('[api] 1y/all export is explicitly policy-limited instead of faking rows');
  const limitedExport = await apiCall(pb, '/api/analytics/export?range=1y&dimension=country', {
    token: auth.admin,
    stepUp: adminStepUp,
  });
  assert(limitedExport.status === 200, `1y export returned ${brief(limitedExport)}`);
  assert(String(limitedExport.headers.get('x-exported-rows')) === '0', `1y export X-Exported-Rows=${limitedExport.headers.get('x-exported-rows')}`);
  assert(String(limitedExport.headers.get('x-truncated')) === 'false', `1y export X-Truncated=${limitedExport.headers.get('x-truncated')}`);
  const limitedCsv = String(limitedExport.rawText || '');
  assert(limitedCsv.indexOf('detail=POLICY_LIMITED') !== -1, 'the 1y export header must state POLICY_LIMITED');
  assert(
    limitedCsv.split(/\r?\n/).filter((line) => /^country,/.test(line)).length === 0,
    'the 1y export must not emit drilldown rows',
  );

  log('[api] export ranking failures are 500 QUERY_FAILED, never a fake 0-row CSV');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/break-table?table=posts&mode=rename'), 'break posts');
  try {
    const brokenExport = await apiCall(pb, '/api/analytics/export?range=7d&dimension=post', {
      token: auth.admin,
      stepUp: adminStepUp,
    });
    apiError(brokenExport, 500, 'QUERY_FAILED', 'export with a failed ranking');
    assert(
      String(brokenExport.rawText || '').indexOf('dimension,key,label') === -1,
      'a failed export must not return a header-only CSV that looks like zero rows',
    );
  } finally {
    apiJson(await request(pb, 'POST', '/api/test/analytics-api/break-table?table=posts&mode=restore'), 'restore posts');
  }
  const recoveredExport = await apiCall(pb, '/api/analytics/export?range=7d&dimension=post', {
    token: auth.admin,
    stepUp: adminStepUp,
  });
  assert(recoveredExport.status === 200, `export after restore returned ${brief(recoveredExport)}`);
  assert(Number(recoveredExport.headers.get('x-exported-rows')) > 0, 'the export must work again once the ranking query recovers');

  log('[api] range=all without readable meta fails closed instead of a one-day window');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/break-meta?mode=missing'), 'drop the analytics_meta row');
  apiError(await apiCall(pb, '/api/analytics/overview?range=all'), 503, 'META_UNAVAILABLE', 'all overview without meta');
  const withoutMeta30 = apiJson(await apiCall(pb, '/api/analytics/overview?range=30d'), '30d overview without meta');
  assert(withoutMeta30.metrics.pageViews === e30.pageViews, `30d without meta pageViews=${withoutMeta30.metrics.pageViews}, expected ${e30.pageViews}`);

  log('[api] a fresh deployment without meta never fabricates a comparison');
  const freshCompare = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d&compare=previous'),
    '30d compare without meta',
  );
  assert(freshCompare.compare.available === false, `fresh compare availability=${JSON.stringify(freshCompare.compare)}`);
  assert(
    freshCompare.compare.baseline === null && freshCompare.compare.delta === null,
    'a fresh deploy must not zero-fill the previous window',
  );
  assert(freshCompare.compare.reason === 'PREVIOUS_WINDOW_NOT_COVERED', `fresh compare reason=${freshCompare.compare.reason}`);
  assert(
    Array.isArray(freshCompare.previousSeries) && freshCompare.previousSeries.length === 0,
    `fresh previousSeries=${JSON.stringify(freshCompare.previousSeries)} (must be empty)`,
  );
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/break-meta?mode=table'), 'rename the analytics_meta table');
  apiError(await apiCall(pb, '/api/analytics/overview?range=all'), 503, 'META_UNAVAILABLE', 'all overview with an unreadable meta table');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/restore-meta'), 'restore the analytics meta');
  const restoredAll = apiJson(await apiCall(pb, '/api/analytics/overview?range=all'), 'all overview after meta restore');
  assert(restoredAll.metrics.pageViews === e1y.pageViews, `all after meta restore pageViews=${restoredAll.metrics.pageViews}, expected ${e1y.pageViews}`);

  log('[api] CSV export truncates at 10000 aggregate rows');
  const seeded = apiJson(
    await request(pb, 'POST', `/api/test/analytics-api/seed-export-paths?day=${encodeURIComponent(seed.d10)}&count=10001`),
    'seed export paths',
  );
  assert(seeded.inserted === 10001, `seeded rows=${seeded.inserted}`);
  const truncatedRes = await apiCall(pb, '/api/analytics/export?range=30d&dimension=path', {
    token: auth.admin,
    stepUp: adminStepUp,
  });
  assert(truncatedRes.status === 200, `truncated export returned ${brief(truncatedRes)}`);
  assert(String(truncatedRes.headers.get('x-exported-rows')) === '10000', `truncated X-Exported-Rows=${truncatedRes.headers.get('x-exported-rows')}`);
  assert(String(truncatedRes.headers.get('x-truncated')) === 'true', `truncated X-Truncated=${truncatedRes.headers.get('x-truncated')}`);
  const truncatedRows = String(truncatedRes.rawText || '')
    .split(/\r?\n/)
    .filter((line) => /^path,/.test(line));
  assert(truncatedRows.length === 10000, `truncated data rows=${truncatedRows.length}, expected 10000`);

  // 缓存隔离：公开与管理视角不得共用缓存条目（同一查询、不同权限）。
  log('[api] cache keys are scoped by query and access scope');
  const publicAgain = apiJson(await apiCall(pb, '/api/analytics/overview?range=7d'), '7d public overview');
  const adminAgain = apiJson(await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.admin }), '7d admin overview');
  assert(publicAgain.topDevices === null, 'the public 7d cache entry leaked the admin device distribution');
  assert(Array.isArray(adminAgain.topDevices), 'the admin 7d cache entry lost the device distribution');

  // ---------------------------------------------------------------- 排行取数契约（Task 13）
  // 总览不查分页总数、排行只聚合一次；文章标签只按「入榜 ID」批量读取，
  // 国家/设备等维度不加载全站文章。计数由 pb_hooks/lib/analytics_query.js 的诊断
  // 计数器提供（生产路由从不读取），细节矩阵见 scripts/test-analytics-ranking-local.mjs。
  log('[api] overview ranks without a pagination total and reads labels only for ranked ids');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset analytics caches');
  apiJson(await apiCall(pb, '/api/analytics/overview?range=30d', { token: auth.admin }), '30d admin overview (cold label cache)');
  const coldStats = apiJson(await request(pb, 'GET', '/api/test/analytics-api/cache-stats'), 'analytics cache stats (cold)');
  assert(
    coldStats.rankingTotals === 0,
    `overview ranking totals=${coldStats.rankingTotals}, expected 0 (overview never paginates)`,
  );
  assert(
    coldStats.rankingPages >= coldStats.rankingCalls && coldStats.rankingPages <= coldStats.rankingCalls * 2,
    `overview ranking calls=${coldStats.rankingCalls} pages=${coldStats.rankingPages} (mixed-daily has at most two sources per ranking and no extra total pass)`,
  );
  assert(coldStats.postLabelQueries >= 1, 'the top posts branch must resolve labels for the ranked ids');
  assert(
    coldStats.postLabelRows <= 10,
    `label reads=${coldStats.postLabelRows} rows, expected only the ranked post ids (never the whole site)`,
  );
  apiJson(await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.admin }), '7d admin overview (warm label cache)');
  const warmStats = apiJson(await request(pb, 'GET', '/api/test/analytics-api/cache-stats'), 'analytics cache stats (warm)');
  assert(
    warmStats.postLabelQueries === coldStats.postLabelQueries,
    `a second overview re-read ${warmStats.postLabelQueries - coldStats.postLabelQueries} label batch(es), expected 0`,
  );

  log('[api] an empty ranking returns total 0 without touching the posts table');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset caches before the empty ranking');
  const emptyRanking = apiJson(
    await apiCall(
      pb,
      '/api/analytics/drilldown?range=30d&dimension=post&referrerOrigin=' + encodeURIComponent('https://never.example'),
      { token: auth.admin, stepUp: adminStepUp },
    ),
    'empty ranking drilldown',
  );
  assert(emptyRanking.items.length === 0, `empty ranking returned ${emptyRanking.items.length} item(s)`);
  assert(
    emptyRanking.pagination.total === 0 && emptyRanking.pagination.totalPages === 0,
    `empty ranking pagination=${JSON.stringify(emptyRanking.pagination)}`,
  );
  const emptyStats = apiJson(await request(pb, 'GET', '/api/test/analytics-api/cache-stats'), 'analytics cache stats (empty ranking)');
  assert(
    emptyStats.postLabelQueries === 0,
    `an empty ranking read ${emptyStats.postLabelQueries} label batch(es), expected 0`,
  );

  // ---------------------------------------------------------------- 匿名 overview 限流
  log('[api] anonymous overview is rate limited per client IP (30/min)');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset the anonymous rate bucket');
  for (let i = 1; i <= 30; i++) {
    const allowedRes = await apiCall(pb, '/api/analytics/overview?range=7d');
    assert(allowedRes.status === 200, `anonymous overview #${i} returned ${brief(allowedRes)} (must stay within 30/min)`);
  }
  const limitedRes = await apiCall(pb, '/api/analytics/overview?range=7d');
  apiError(limitedRes, 429, 'RATE_LIMITED', 'anonymous overview #31');
  assert(Number(limitedRes.headers.get('retry-after')) >= 1, `429 Retry-After=${limitedRes.headers.get('retry-after')} must be a positive number of seconds`);
  // 限流只针对匿名公开查询：带 admin token 的 overview 不受影响。
  const adminAfterLimit = await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.admin });
  assert(adminAfterLimit.status === 200, `authenticated overview returned ${brief(adminAfterLimit)} after the anonymous bucket was exhausted`);

  // ---------------------------------------------------------------- 认证 reader 同样限流
  // 匿名桶只约束未认证请求时，reader 可以无限放大查询成本（每次都是新权限范围 +
  // 新的缓存条目）。这里锁定：reader 30 次/分钟（与匿名同阈值，按用户身份分桶），
  // admin / super_admin 豁免；reader 的桶不消耗匿名桶。
  log('[api] authenticated readers are rate limited (30/min); admins stay exempt');
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset the rate buckets before the reader test');
  for (let i = 1; i <= 30; i++) {
    const readerRes = await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.reader });
    assert(readerRes.status === 200, `reader overview #${i} returned ${brief(readerRes)} (must stay within 30/min)`);
  }
  const readerLimited = await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.reader });
  apiError(readerLimited, 429, 'RATE_LIMITED', 'reader overview #31');
  assert(Number(readerLimited.headers.get('retry-after')) >= 1, 'a reader 429 must send Retry-After');
  const anonymousAfterReader = await apiCall(pb, '/api/analytics/overview?range=7d');
  assert(
    anonymousAfterReader.status === 200,
    `anonymous overview after the reader bucket was exhausted returned ${brief(anonymousAfterReader)}`,
  );
  const adminAfterReader = await apiCall(pb, '/api/analytics/overview?range=7d', { token: auth.admin });
  assert(
    adminAfterReader.status === 200,
    `admin overview after the reader bucket was exhausted returned ${brief(adminAfterReader)}`,
  );

  // ---------------------------------------------------------------- 历史 post_id 回填
  // 历史 /posts/<slug> 行（post_id 迁移之前写入）必须按规范化 path + 当前 posts
  // 的唯一 slug 恢复文章归属：published / draft / archived 都算；已删除/不存在的
  // slug 保持空值（绝不伪造），已有 post_id 的行一律不改。回填幂等，可重复执行。
  log('[api] historical /posts/<slug> rows recover post identity; deleted slugs stay unavailable');
  function viewsOfPostDrill(body, key) {
    const row = (body.items || []).find((item) => item.key === key);
    return row ? row.views : 0;
  }
  const postDimBefore = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&limit=100', { token: auth.admin, stepUp: adminStepUp }),
    'post drilldown before the post_id backfill',
  );
  const p1ViewsBefore = viewsOfPostDrill(postDimBefore, posts.p1);
  const p2ViewsBefore = viewsOfPostDrill(postDimBefore, posts.p2);
  const unavailableBefore = viewsOfPostDrill(postDimBefore, 'unavailable');

  const seededHistory = apiJson(
    await request(pb, 'POST', '/api/test/analytics-api/history-post-ids?mode=seed'),
    'seed historical post_id rows',
  );
  assert(seededHistory.inserted === 5, `seeded history rows=${seededHistory.inserted}, expected 5`);
  const historyDay = seededHistory.day;
  assert(seededHistory.posts.published === posts.p1, `published fixture post=${seededHistory.posts.published}`);
  assert(seededHistory.posts.archived === posts.p4, `archived fixture post=${seededHistory.posts.archived}`);
  assert(seededHistory.posts.draft === posts.p5, `draft fixture post=${seededHistory.posts.draft}`);
  assert(seededHistory.posts.deleted === '', 'the deleted slug must not resolve to any post');

  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset caches before the post_id backfill');
  const backfillFirst = apiJson(
    await request(pb, 'POST', '/api/test/analytics-api/history-post-ids?mode=backfill'),
    'backfill historical post ids',
  );
  const firstReport = backfillFirst.report || {};
  assert(
    backfillFirst.result.updatedRows === 3,
    `updatedRows=${backfillFirst.result.updatedRows}, expected 3 (published + archived + draft)`,
  );
  assert(
    backfillFirst.result.missingPaths === 1,
    `missingPaths=${backfillFirst.result.missingPaths}, expected 1 (the deleted slug)`,
  );
  assert(backfillFirst.result.ambiguousPaths === 0, `ambiguousPaths=${backfillFirst.result.ambiguousPaths}, expected 0`);
  assert(
    firstReport['hist-postid-published'] === posts.p1,
    `published history post_id=${firstReport['hist-postid-published']}, expected ${posts.p1}`,
  );
  assert(firstReport['hist-postid-archived'] === posts.p4, 'archived history rows must keep their post identity');
  assert(firstReport['hist-postid-draft'] === posts.p5, 'draft history rows must keep their post identity');
  assert(firstReport['hist-postid-deleted'] === '', 'a deleted slug must stay unresolved (never fabricated)');
  assert(
    firstReport['hist-postid-existing'] === posts.p2,
    'a row with an existing post_id must never be rewritten',
  );
  assert(
    backfillFirst.refinalized.includes(historyDay),
    `refinalized=${JSON.stringify(backfillFirst.refinalized)}, expected ${historyDay}`,
  );
  assert(backfillFirst.refinalizeError === '', `refinalizeError=${backfillFirst.refinalizeError}`);

  // 幂等：第二次执行不扫描、不更新、不改写任何已有归属。
  const backfillAgain = apiJson(
    await request(pb, 'POST', '/api/test/analytics-api/history-post-ids?mode=backfill'),
    'backfill historical post ids again',
  );
  assert(
    backfillAgain.result.updatedRows === 0,
    `second backfill updatedRows=${backfillAgain.result.updatedRows}, expected 0 (idempotent)`,
  );
  // 已删除的 slug 永远无法解析，因此每次都会重新扫描这一条（0 行更新）；
  // 已回填的路径不再出现在扫描结果里，证明不会累加或改写已有归属。
  assert(
    backfillAgain.result.scannedPaths === 1,
    `second backfill scannedPaths=${backfillAgain.result.scannedPaths}, expected 1 (the unresolved deleted slug)`,
  );
  assert(
    backfillAgain.result.resolvedPaths === 0,
    `second backfill resolvedPaths=${backfillAgain.result.resolvedPaths}, expected 0`,
  );
  assert(
    (backfillAgain.report || {})['hist-postid-published'] === posts.p1,
    'the second backfill must not change the resolved identity',
  );

  // 回填 + 日结重算之后：文章排行拿回历史浏览，unavailable 只保留真正不可见的行。
  apiJson(await request(pb, 'POST', '/api/test/analytics-api/reset-caches'), 'reset caches after the post_id backfill');
  const postDimAfter = apiJson(
    await apiCall(pb, '/api/analytics/drilldown?range=30d&dimension=post&limit=100', { token: auth.admin, stepUp: adminStepUp }),
    'post drilldown after the post_id backfill',
  );
  assert(
    viewsOfPostDrill(postDimAfter, posts.p1) === p1ViewsBefore + 1,
    `p1 views=${viewsOfPostDrill(postDimAfter, posts.p1)}, expected ${p1ViewsBefore + 1} (the recovered historical row)`,
  );
  assert(
    viewsOfPostDrill(postDimAfter, posts.p2) === p2ViewsBefore + 1,
    `p2 views=${viewsOfPostDrill(postDimAfter, posts.p2)}, expected ${p2ViewsBefore + 1} (pre-existing id left untouched)`,
  );
  assert(
    viewsOfPostDrill(postDimAfter, 'unavailable') === unavailableBefore + 3,
    `unavailable views=${viewsOfPostDrill(postDimAfter, 'unavailable')}, expected ${unavailableBefore + 3} (archived + draft + deleted)`,
  );
  // 混合来源的 overview 排行来自重算后的 rollup：恢复归属的已发布文章必须显示
  // 真实标题/slug，不能再被标成「已下架文章」。
  const overviewAfterBackfill = apiJson(
    await apiCall(pb, '/api/analytics/overview?range=30d', { token: auth.admin }),
    '30d admin overview after the post_id backfill',
  );
  const p1Top = (overviewAfterBackfill.topPosts || []).find((row) => row.key === posts.p1);
  assert(p1Top, 'the recovered published post must stay in the rollup top posts');
  assert(p1Top.title === 'Fixture One', `recovered post title=${p1Top.title}, expected Fixture One`);
  assert(p1Top.slug === 'api-fixture-one', `recovered post slug=${p1Top.slug}`);

  log('[api] PASS');
}

// ---------------------------------------------------------------- main

async function main() {
  assert(PB_OVERRIDE === null || typeof PB_OVERRIDE === 'string', '--pb requires an explicit binary path');

  await runSchedulerContract();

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
  let pb = new PocketBase(bin, root, port, {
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

    // Task 3 的日界断言必须在 TZ=UTC 的 PocketBase 上跑：固定 +08:00 的实现不受
    // 进程时区影响，而 DATE(created,'localtime') 会在这里把 D-1 的 UTC 起点行
    // 错归到 D-2。复用同一个数据目录与已应用的迁移，只重启进程换时区。
    log('\n[rollup] restarting PocketBase with TZ=UTC (fixed +08:00 boundary proof)');
    await pb.stop();
    const rollupPort = await getFreePort();
    pb = new PocketBase(bin, root, rollupPort, { TZ: 'UTC' });
    const rollupHealth = await pb.start();
    log(`health(TZ=UTC): ${rollupHealth.status} ${JSON.stringify(rollupHealth.body)}`);
    await runRollupFlow(pb);

    // Task 4 统一分析接口：在同一个 TZ=UTC 进程里验证 raw/rollup 矩阵、公开隐私、
    // step-up 权限与有界 CSV。夹具会先把 page_views / analytics_* 清零并重建数据。
    await runAnalyticsApiFlow(pb);

    const fatal = await pb.fatalExcerpt();
    assert(!fatal, `PocketBase logged a Go fatal error during the analytics suite:\n${fatal}`);

    log('\nANALYTICS SCHEMA + ROLLUP SUITE PASSED');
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
