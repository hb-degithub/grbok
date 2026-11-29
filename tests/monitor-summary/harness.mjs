// B12 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 设计约束（与 tests/bookmark-count、tests/ai-comment-race 一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录；
//   * 不连接生产：只监听 127.0.0.1 的随机端口；邮件/AI/归档出口全部关闭；
//   * 全新数据目录先以空 hooks/迁移目录引导一次（否则 001 迁移会报 no such table）；
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/monitor-summary/fixtures/ 追加进同一个 pb_hooks 副本。
//
// 与生产实例的唯一差异（有意为之）：复制时停用 monitor_probe.pb.js 的每分钟 cron。
// 公开状态路径的读取量断言要求数据在测量窗口内稳定；探针每分钟写入会改变样本总数
// 并可能落在旧/新两次渲染之间。计划第 12 项要求「不把每分钟采样的数据库写入计入
// 请求延迟」——这里通过停用 cron 并单独触发一次 runProbes 来隔离这两类开销。
//
// 由 scripts/test-monitor-summary.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/monitor-summary/` 时按内置候选路径解析。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { mkdir, mkdtemp, open, readFile, rm, cp, access, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
const HOOKS = {
  fixture: { source: path.join(HERE, 'fixtures', 'monitor_summary_fixture.pb.js'), target: 'zz_monitor_summary_fixture.pb.js' },
  helpers: { source: path.join(HERE, 'fixtures', 'monitor_summary_helpers.js'), target: 'b12_monitor_summary_helpers.js' },
};
const DISABLED_HOOKS = ['monitor_probe.pb.js'];

export function log(message) {
  process.stdout.write(message + '\n');
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('failed to allocate a loopback port'))));
    });
  });
}

export function candidatePbBinaries(explicit) {
  return [
    typeof explicit === 'string' ? explicit : '',
    typeof process.env.PB_BINARY === 'string' ? process.env.PB_BINARY : '',
    '/tmp/o2-verify-tools/pb/pocketbase',
    path.join(REPO_ROOT, 'tmp', `pocketbase-v${PB_VERSION}`, process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase'),
    path.join(REPO_ROOT, 'tmp', 'pocketbase', process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase'),
  ].filter(Boolean);
}

async function isExecutable(candidate) {
  try {
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolvePbBinary(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) {
    const resolved = path.resolve(explicit);
    if (!(await isExecutable(resolved))) throw new Error(`PocketBase binary is not executable: ${resolved}`);
    return resolved;
  }
  for (const candidate of candidatePbBinaries('')) {
    if (!path.isAbsolute(candidate)) continue;
    if (await isExecutable(candidate)) return candidate;
  }
  const probe = spawnSync('pocketbase', ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (probe.status === 0) {
    const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['pocketbase'], { encoding: 'utf8' });
    const found = String(which.stdout || '').split(/\r?\n/).map((value) => value.trim()).find(Boolean);
    if (found) return found;
  }
  throw new Error(
    `PocketBase ${PB_VERSION} binary not found. Pass --pb <path> or set PB_BINARY. `
      + `Tried: ${candidatePbBinaries('').join(', ')}, and "pocketbase" on PATH.`,
  );
}

export function pbVersion(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.status !== 0) throw new Error(`"${bin} --version" exited ${result.status}: ${output}`);
  return output;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseEnv(port) {
  return {
    ...process.env,
    // 仅本地测试 secret；永远不匹配生产。
    PB_ENCRYPTION_KEY: '0'.repeat(64),
    MAIL_HASH_SECRET: 'local-test-mail-hash-secret-000000000000',
    MAIL_INTERNAL_SECRET: 'local-test-mail-internal-secret-000000',
    MAIL_ARCHIVE_HMAC_SECRET: 'local-test-mail-archive-secret-0000000',
    ADMIN_AUTH_INTERNAL_SECRET: 'local-test-admin-internal-secret-000000',
    ADMIN_AUTH_RP_ID: 'localhost',
    ADMIN_AUTH_ORIGIN: `http://127.0.0.1:${port}`,
    // 出口全部关闭：本任务不涉及邮件、AI、归档投递。
    MAIL_GATEWAY_ENABLED: 'false',
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    AI_ALLOWED_ORIGINS: 'http://127.0.0.1:9',
    AI_API_KEY: '',
    AI_BASE_URL: '',
    AI_MODEL: '',
    // 探针外部目标指向立即拒绝的本地端口：单独触发 runProbes 时不等待 DNS/超时。
    MONITOR_SITE_URL: 'http://127.0.0.1:9/',
    ADMIN_AUTH_INTERNAL_URL: 'http://127.0.0.1:9',
    PUBLIC_SITE_URL: `http://127.0.0.1:${port}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${port}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${port}`,
    TZ: 'Asia/Shanghai',
    PB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
  };
}

async function httpRequest(base, method, urlPath, { body, token, timeoutMs = 30000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = String(token);
  const started = performance.now();
  const response = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  const wallMs = performance.now() - started;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, wallMs };
}

async function readTail(logFile, maxLines = 200) {
  try {
    const text = await readFile(logFile, 'utf8');
    return text.split(/\r?\n/).slice(-maxLines).join('\n');
  } catch {
    return '(no pocketbase log)';
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  let deadline = Date.now() + 10000;
  while (Date.now() < deadline && child.exitCode === null) await sleep(100);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    deadline = Date.now() + 5000;
    while (Date.now() < deadline && child.exitCode === null) await sleep(100);
  }
}

async function startInstance({ bin, root, port, hooksDir, migrationsDir, logFile, label }) {
  const dataDir = path.join(root, 'pb_data');
  await mkdir(dataDir, { recursive: true });
  const fd = await open(logFile, 'a');
  await fd.write(
    `\n==== start ${new Date().toISOString()} [${label}] ${bin} serve --dir=${dataDir} --http=127.0.0.1:${port}\n`,
  );
  const child = spawn(bin, [
    'serve',
    `--dir=${dataDir}`,
    `--hooksDir=${hooksDir}`,
    `--migrationsDir=${migrationsDir}`,
    `--http=127.0.0.1:${port}`,
    '--hooksWatch=false',
  ], {
    cwd: root,
    env: baseEnv(port),
    stdio: ['ignore', fd.fd, fd.fd],
    windowsHide: true,
  });
  await fd.close();

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`PocketBase [${label}] exited early with code ${child.exitCode}\n${await readTail(logFile)}`);
    }
    try {
      const health = await httpRequest(base, 'GET', '/api/health', { timeoutMs: 1500 });
      if (health.status === 200) return child;
    } catch {
      /* not ready yet */
    }
    await sleep(150);
  }
  await stopChild(child);
  throw new Error(`PocketBase [${label}] did not become healthy within 180s\n${await readTail(logFile)}`);
}

export class MonitorSummaryHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.MONITOR_SUMMARY_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.hooksDir = '';
    this.migrationsDir = '';
    this.adminToken = '';
    this.adminId = '';
  }

  say(message) {
    this.logger(message);
  }

  async start() {
    this.bin = await resolvePbBinary(this.explicitPb);
    this.version = pbVersion(this.bin);
    if (!this.version.includes(PB_VERSION)) {
      throw new Error(`expected PocketBase ${PB_VERSION}, got "${this.version}" (${this.bin})`);
    }
    this.say(`pocketbase: ${this.bin}`);
    this.say(`version: ${this.version}`);

    this.root = await mkdtemp(path.join(os.tmpdir(), 'monitor-summary-'));
    this.say(`temp dir: ${this.root}${this.keep ? ' (kept)' : ''}`);

    // 1) 用同一个数据目录、但空的 hooks/迁移目录引导一次系统表。
    const emptyHooks = path.join(this.root, '_bootstrap_empty', 'pb_hooks');
    const emptyMigrations = path.join(this.root, '_bootstrap_empty', 'pb_migrations');
    await mkdir(emptyHooks, { recursive: true });
    await mkdir(emptyMigrations, { recursive: true });
    const bootstrapPort = await getFreePort();
    const bootstrapChild = await startInstance({
      bin: this.bin,
      root: this.root,
      port: bootstrapPort,
      hooksDir: emptyHooks,
      migrationsDir: emptyMigrations,
      logFile: path.join(this.root, 'pocketbase-bootstrap.log'),
      label: 'bootstrap',
    });
    await stopChild(bootstrapChild);
    await rm(path.join(this.root, '_bootstrap_empty'), { recursive: true, force: true });

    // 2) 复制当前工作区的 hooks + 迁移，再追加测试夹具。
    this.port = await getFreePort();
    this.base = `http://127.0.0.1:${this.port}`;
    this.logFile = path.join(this.root, 'pocketbase.log');
    this.hooksDir = path.join(this.root, 'pb_hooks');
    this.migrationsDir = path.join(this.root, 'pb_migrations');
    await cp(path.join(REPO_ROOT, 'pb_hooks'), this.hooksDir, { recursive: true });
    await cp(path.join(REPO_ROOT, 'pb_migrations'), this.migrationsDir, { recursive: true });
    for (const name of DISABLED_HOOKS) {
      try {
        await rm(path.join(this.hooksDir, name), { force: true });
      } catch {
        /* already absent */
      }
    }
    for (const hook of Object.values(HOOKS)) {
      const source = await readFile(hook.source, 'utf8');
      assert.ok(source.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, hook.source)}`);
      await writeFile(path.join(this.hooksDir, hook.target), source);
    }

    // 3) 启动被测实例并等待健康检查（首次启动会应用全部迁移）。
    this.child = await startInstance({
      bin: this.bin,
      root: this.root,
      port: this.port,
      hooksDir: this.hooksDir,
      migrationsDir: this.migrationsDir,
      logFile: this.logFile,
      label: 'subject',
    });
    this.say(`ready: ${this.base}`);

    const bootstrap = await this.request('POST', '/api/test/monitor-summary/bootstrap', { body: {} });
    assert.equal(bootstrap.status, 200, `fixture bootstrap failed: ${bootstrap.status} ${bootstrap.text}`);
    assert.ok(bootstrap.json && bootstrap.json.token, 'fixture bootstrap must return an admin token');
    this.adminToken = String(bootstrap.json.token);
    this.adminId = String(bootstrap.json.id || '');
    this.say(`admin user: ${this.adminId}`);
  }

  async request(method, urlPath, options = {}) {
    return httpRequest(this.base, method, urlPath, options);
  }

  async reset() {
    const response = await this.request('POST', '/api/test/monitor-summary/reset', { body: {} });
    assert.equal(response.status, 200, `reset failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async series(spec) {
    const response = await this.request('POST', '/api/test/monitor-summary/series', {
      body: spec,
      timeoutMs: 120000,
    });
    assert.equal(response.status, 200, `series failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async rows(rows, tag = 'r') {
    const response = await this.request('POST', '/api/test/monitor-summary/rows', {
      body: { rows, tag },
      timeoutMs: 120000,
    });
    assert.equal(response.status, 200, `rows failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async host(rows) {
    const response = await this.request('POST', '/api/test/monitor-summary/host', {
      body: { rows },
      timeoutMs: 120000,
    });
    assert.equal(response.status, 200, `host rows failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async counts() {
    const response = await this.request('GET', '/api/test/monitor-summary/counts');
    assert.equal(response.status, 200, `counts failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async compare(now) {
    const response = await this.request('GET', `/api/test/monitor-summary/compare?now=${encodeURIComponent(String(now))}`);
    assert.equal(response.status, 200, `compare failed: ${response.status} ${response.text}`);
    assert.ok(response.json && response.json.stats, 'compare must return stats');
    return { ...response.json, wallMs: response.wallMs };
  }

  async explain() {
    const response = await this.request('GET', '/api/test/monitor-summary/explain');
    assert.equal(response.status, 200, `explain failed: ${response.status} ${response.text}`);
    return response.json.details || [];
  }

  async bench({ mode = 'cold', iterations = 10, now }) {
    const response = await this.request('POST', '/api/test/monitor-summary/bench', {
      body: { mode, iterations, now },
      timeoutMs: 180000,
    });
    assert.equal(response.status, 200, `bench failed: ${response.status} ${response.text}`);
    return { ...response.json, wallMs: response.wallMs };
  }

  async clearCache() {
    const response = await this.request('POST', '/api/test/monitor-summary/clear-cache', { body: {} });
    assert.equal(response.status, 200, `clear-cache failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async probe() {
    const response = await this.request('POST', '/api/test/monitor-summary/probe', { body: {}, timeoutMs: 120000 });
    assert.equal(response.status, 200, `probe failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 生产公开状态路由（真实 handler + 真实 globalThis 缓存）。 */
  async publicStatus() {
    return this.request('GET', '/api/public/status', { timeoutMs: 60000 });
  }

  /** 后台汇总（P50/P95 + 7d），使用真实 admin 角色用户 token。 */
  async adminSummary() {
    return this.request('GET', '/api/blog-admin/monitor/summary', {
      token: this.adminToken,
      timeoutMs: 60000,
    });
  }

  async stop() {
    const child = this.child;
    this.child = null;
    await stopChild(child);
    if (this.root && !this.keep) {
      await rm(this.root, { recursive: true, force: true });
    } else if (this.root) {
      this.say(`kept temp dir: ${this.root}`);
    }
  }
}
