// B11 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 设计约束（与 tests/ai-comment-race、tests/mail-reply-ref 一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录；
//   * 不连接生产：只监听 127.0.0.1 的随机端口；邮件/AI/归档出口全部关闭；
//   * 全新数据目录先以空 hooks/迁移目录引导一次（否则 001 迁移会报 no such table）；
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/bookmark-count/fixtures/ 追加进同一个 pb_hooks 副本。
//
// 由 scripts/test-bookmark-count.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/bookmark-count/` 时按内置候选路径解析。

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
const FIXTURE = {
  source: path.join(HERE, 'fixtures', 'bookmark_count_fixture.pb.js'),
  target: 'zz_bookmark_count_fixture.pb.js',
};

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
  const response = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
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

export class BookmarkCountHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.BOOKMARK_COUNT_KEEP === '1';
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
    this.users = [];
    this.slugs = new Set();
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

    this.root = await mkdtemp(path.join(os.tmpdir(), 'bookmark-count-'));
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
    const fixtureSource = await readFile(FIXTURE.source, 'utf8');
    assert.ok(fixtureSource.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, FIXTURE.source)}`);
    await writeFile(path.join(this.hooksDir, FIXTURE.target), fixtureSource);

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

    const bootstrap = await this.request('POST', '/api/test/bookmark-count/bootstrap', { body: {} });
    assert.equal(bootstrap.status, 200, `fixture bootstrap failed: ${bootstrap.status} ${bootstrap.text}`);
    assert.ok(bootstrap.json && bootstrap.json.adminToken, 'fixture bootstrap must return an admin token');
    this.adminToken = String(bootstrap.json.adminToken);
    this.adminId = String(bootstrap.json.adminId || '');
    this.say(`native admin: ${this.adminId}`);
  }

  async request(method, urlPath, options = {}) {
    return httpRequest(this.base, method, urlPath, options);
  }

  uniqueSlug(prefix = 'b11') {
    let slug = '';
    do {
      slug = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
    } while (this.slugs.has(slug));
    this.slugs.add(slug);
    return slug;
  }

  async seedUser(index) {
    const email = `b11-reader-${index}@example.local`;
    const response = await this.request('POST', '/api/test/bookmark-count/seed-user', {
      body: { email, name: `B11 Reader ${index}` },
    });
    assert.equal(response.status, 200, `seed user failed: ${response.status} ${response.text}`);
    assert.ok(response.json && response.json.token, `seed user must return a token: ${response.text}`);
    const user = {
      id: String(response.json.id),
      email,
      token: String(response.json.token),
      index,
    };
    this.users.push(user);
    return user;
  }

  async seedUsers(count) {
    const users = [];
    for (let i = 1; i <= count; i++) users.push(await this.seedUser(i));
    this.say(`seeded users: ${count}`);
    return users;
  }

  /** 原生 admin 直接建已发布文章（绕过 posts 集合规则，用于构造收藏目标）。 */
  async createPost(overrides = {}) {
    const body = {
      title: 'B11 fixture post',
      slug: this.uniqueSlug(),
      content: '<p>b11 fixture</p>',
      status: 'published',
      author: this.users.length ? this.users[0].id : '',
      ...overrides,
    };
    const response = await this.request('POST', '/api/collections/posts/records', {
      body,
      token: this.adminToken,
    });
    assert.equal(response.status, 200, `post create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 独立计数：PB 原生 admin 列表接口的 totalItems（与 countBookmarks 实现无关）。 */
  async rawTotal(postId) {
    const filter = encodeURIComponent(`post = "${postId}"`);
    const response = await this.request(
      'GET',
      `/api/collections/post_bookmarks/records?perPage=1&page=1&filter=${filter}`,
      { token: this.adminToken },
    );
    assert.equal(response.status, 200, `raw total failed: ${response.status} ${response.text}`);
    assert.ok(response.json && typeof response.json.totalItems === 'number', `raw total shape: ${response.text}`);
    return response.json.totalItems;
  }

  async resetRate() {
    const response = await this.request('POST', '/api/test/bookmark-count/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async insertRows({ postId, count, mode = 'dao', tag }) {
    const response = await this.request('POST', '/api/test/bookmark-count/rows', {
      body: { postId, count, mode, tag: tag || this.uniqueSlug('t').replace(/-/g, '') },
      timeoutMs: 120000,
    });
    assert.equal(response.status, 200, `insert rows failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async explain(postId) {
    const response = await this.request(
      'GET',
      `/api/test/bookmark-count/explain?post=${encodeURIComponent(postId)}`,
    );
    assert.equal(response.status, 200, `explain failed: ${response.status} ${response.text}`);
    return response.json.details || [];
  }

  async bench({ postId, mode = 'count', iterations = 1 }) {
    const started = performance.now();
    const response = await this.request('POST', '/api/test/bookmark-count/bench', {
      body: { postId, mode, iterations },
      timeoutMs: 180000,
    });
    const ms = performance.now() - started;
    return { status: response.status, json: response.json, text: response.text, ms };
  }

  async benchTx({ postId, iterations = 1, userId = '' }) {
    const started = performance.now();
    const response = await this.request('POST', '/api/test/bookmark-count/bench-tx', {
      body: { postId, iterations, userId },
      timeoutMs: 180000,
    });
    const ms = performance.now() - started;
    return { status: response.status, json: response.json, text: response.text, ms };
  }

  async trigger({ postId, kind, action }) {
    const response = await this.request('POST', '/api/test/bookmark-count/trigger', {
      body: { postId, kind, action },
    });
    assert.equal(response.status, 200, `trigger ${action}/${kind} failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 收藏/取消收藏端点（真实路由 + 真实鉴权中间件）。 */
  async bookmark(postId, token, method = 'POST') {
    return this.request(method, `/api/posts/${encodeURIComponent(postId)}/bookmark`, {
      token,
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
