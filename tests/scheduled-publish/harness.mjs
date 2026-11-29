// A2 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 设计约束（与 tests/post-authoring/harness.mjs、既有 scripts/test-*-local 驱动一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口，邮件/网关能力全部关闭。
//   * 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
//     "no such table: _collections"（既有驱动已实证）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/scheduled-publish/fixtures/ 追加进同一个 pb_hooks 副本。
//   * TZ 固定为 Asia/Shanghai（与生产一致）：排期按 UTC 存储和比较，
//     本地时区若被误用，跨日边界会在集成测试里暴露。
//
// 由 scripts/test-scheduled-publish.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/scheduled-publish/` 时按内置候选路径解析。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, open, readFile, rm, writeFile, cp, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
export const NATIVE_ADMIN = { email: 'a2-native-admin@example.local', password: 'NativeTest12345!' };
export const SCHEDULE_FIELD = 'scheduled_at';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = [
  {
    source: path.join(HERE, 'fixtures', 'scheduled_publish_control.pb.js'),
    target: 'zz_scheduled_publish_control.pb.js',
  },
];

export function log(message) {
  process.stdout.write(message + '\n');
}

/** PB 的 UTC 空格时间格式："YYYY-MM-DD HH:MM:SS.sssZ" */
export function pbUtc(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`invalid date: ${value}`);
  return date.toISOString().replace('T', ' ');
}

export function isoUtc(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`invalid date: ${value}`);
  return date.toISOString();
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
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
    // 明确关闭全部外部投递/网关路径。
    MAIL_GATEWAY_ENABLED: 'false',
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    PUBLIC_SITE_URL: `http://127.0.0.1:${port}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${port}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${port}`,
    // 生产 TZ=Asia/Shanghai：排期必须按 UTC 存储/比较，本地时区不应参与判定。
    TZ: 'Asia/Shanghai',
    PB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function httpRequest(base, method, urlPath, { body, token, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = token;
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

async function readTail(logFile, maxLines = 160) {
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
  const deadline = Date.now() + 120000;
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
  throw new Error(`PocketBase [${label}] did not become healthy within 120s\n${await readTail(logFile)}`);
}

export class ScheduledPublishHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.SCHEDULED_PUBLISH_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.hooksDir = '';
    this.migrationsDir = '';
    this.dataDir = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.nativeToken = '';
    this.authorId = '';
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

    this.root = await mkdtemp(path.join(os.tmpdir(), 'scheduled-publish-'));
    this.say(`temp dir: ${this.root}${this.keep ? ' (kept)' : ''}`);
    this.dataDir = path.join(this.root, 'pb_data');
    this.hooksDir = path.join(this.root, 'pb_hooks');
    this.migrationsDir = path.join(this.root, 'pb_migrations');
    this.logFile = path.join(this.root, 'pocketbase.log');

    // 1) 用同一个数据目录、但空的 hooks/迁移目录引导一次系统表。
    //    必须与后续实例共用 pb_data，否则 001 迁移会报 "no such table: _collections"。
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
    await cp(path.join(REPO_ROOT, 'pb_hooks'), this.hooksDir, { recursive: true });
    await cp(path.join(REPO_ROOT, 'pb_migrations'), this.migrationsDir, { recursive: true });
    for (const fixture of FIXTURES) {
      const source = await readFile(fixture.source, 'utf8');
      assert.ok(source.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, fixture.source)}`);
      await writeFile(path.join(this.hooksDir, fixture.target), source);
    }

    // 3) 原生 admin 用官方 CLI 写入同一数据目录（仅本地测试账号）。
    this.seedNativeAdmin();

    // 4) 启动被测实例并等待健康检查。
    await this.startSubject();

    this.nativeToken = await this.authenticateNativeAdmin();
    await this.seedAuthor();
    this.say(`ready: ${this.base} (author=${this.authorId})`);
    return this;
  }

  async startSubject({ migrationsDir = this.migrationsDir, label = 'subject' } = {}) {
    this.port = await getFreePort();
    this.base = `http://127.0.0.1:${this.port}`;
    this.child = await startInstance({
      bin: this.bin,
      root: this.root,
      port: this.port,
      hooksDir: this.hooksDir,
      migrationsDir,
      logFile: this.logFile,
      label,
    });
  }

  async request(method, urlPath, options = {}) {
    return httpRequest(this.base, method, urlPath, options);
  }

  seedNativeAdmin() {
    const result = spawnSync(this.bin, [
      'admin',
      'create',
      NATIVE_ADMIN.email,
      NATIVE_ADMIN.password,
      `--dir=${this.dataDir}`,
      '--automigrate=false',
    ], { encoding: 'utf8', timeout: 30000 });
    if (result.error) throw new Error(`pocketbase admin create failed to start: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`pocketbase admin create exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
    }
  }

  async authenticateNativeAdmin() {
    const auth = await this.request('POST', '/api/admins/auth-with-password', {
      body: { identity: NATIVE_ADMIN.email, password: NATIVE_ADMIN.password },
    });
    assert.equal(auth.status, 200, `native admin auth failed: ${auth.status} ${auth.text}`);
    assert.ok(auth.json && auth.json.token, 'native admin auth must return a token');
    return String(auth.json.token);
  }

  /** posts.author 必填：用夹具写入 author 账号（公开 API 不允许创建 author 角色）。 */
  async seedAuthor() {
    const response = await this.request('POST', '/api/test/scheduled-publish/seed-author', {
      body: { email: 'a2-author@example.local', password: 'AuthorTest12345!' },
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `seed author failed: ${response.status} ${response.text}`);
    assert.equal(response.json.role, 'author');
    assert.equal(response.json.verified, true);
    this.authorId = String(response.json.id);
    return this.authorId;
  }

  async stopSubject() {
    await stopChild(this.child);
    this.child = null;
  }

  /** 重启被测实例（同一数据目录，新的回环端口），用于迁移回滚验证。 */
  async restart() {
    await this.stopSubject();
    await this.startSubject();
    this.nativeToken = await this.authenticateNativeAdmin();
  }

  /**
   * 从指定迁移文件开始（含该文件）回退 N 条已应用迁移。
   *
   * `pocketbase migrate down` 只按「最后应用时间」回退，且会等待 stdin 确认。
   * 同一数据目录在测试里批量应用迁移时，apply_security_rules.pb.js（字母序在数字之后）
   * 可能比本任务的迁移更晚应用，因此先查询 _migrations 计算需要回退的条数，
   * 再显式传入 `y` 确认 —— 保证回退目标确定，不依赖目录里的文件顺序。
   */
  async migrateDown(fileName) {
    const count = await this.appliedFrom(fileName);
    assert.ok(count > 0, `migration not applied: ${fileName}`);
    await this.stopSubject();
    // PB 0.22 的 down 确认框要求真实 TTY + 光标位置查询回复（管道 stdin 会 cancel），
    // 用 tests/scheduled-publish/pty_run.py 提供 PTY 并自动确认。
    const result = spawnSync('python3', [
      path.join(HERE, 'pty_run.py'),
      this.bin,
      'migrate',
      'down',
      String(count),
      `--dir=${this.dataDir}`,
      `--hooksDir=${this.hooksDir}`,
      `--migrationsDir=${this.migrationsDir}`,
      '--automigrate=false',
    ], { encoding: 'utf8', timeout: 150000, env: baseEnv(0) });
    if (result.error || result.status !== 0) {
      // PTY 偶发在命令成功后仍不退出（例如确认框读完输入后终端未关闭）。
      // 以数据库状态为准：迁移已不在 _migrations 中 → down 实际已完成，可继续。
      const remaining = await this.appliedFrom(fileName);
      if (remaining === 0) {
        this.say(`[harness] migrate down: PTY exited abnormally (${result.error ? result.error.code : result.status}) but migration reverted`);
      } else if (result.error) {
        throw new Error(`migrate down failed to start (python3 + pty required): ${result.error.message}`);
      } else {
        throw new Error(`migrate down exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
      }
    }
    // 关键：用空的迁移目录启动，否则 PB 启动时会把磁盘上仍存在的迁移文件重新 up 回去，
    // 看不到 down 之后的真实 schema。
    const downMigrations = path.join(this.root, '_migrations_down');
    await mkdir(downMigrations, { recursive: true });
    await this.startSubject({ migrationsDir: downMigrations, label: 'subject-a2-down' });
    this.nativeToken = await this.authenticateNativeAdmin();
    return `${result.stdout || ''}${result.stderr || ''}`.trim();
  }

  /**
   * 返回从 fileName（含）开始、按 applied 升序还排在后面的迁移条数。
   * 用 node:sqlite 只读打开 test data.db；不依赖 PB API（0.22 没有迁移查询接口）。
   */
  async appliedFrom(fileName) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(this.dataDir, 'data.db'), { readOnly: true });
    let rows = [];
    try {
      rows = db.prepare('SELECT file FROM _migrations ORDER BY applied ASC').all();
    } finally {
      db.close();
    }
    const index = rows.findIndex((row) => String(row.file) === fileName);
    if (index === -1) return 0;
    return rows.length - index;
  }

  /** 重新应用全部待应用迁移（用于回滚后恢复现场）。 */
  async migrateUp() {
    await this.stopSubject();
    const result = spawnSync(this.bin, [
      'migrate',
      'up',
      `--dir=${this.dataDir}`,
      `--hooksDir=${this.hooksDir}`,
      `--migrationsDir=${this.migrationsDir}`,
      '--automigrate=false',
    ], { encoding: 'utf8', timeout: 60000 });
    if (result.error) throw new Error(`migrate up failed to start: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`migrate up exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
    }
    await this.startSubject({ label: 'subject-a2-up' });
    this.nativeToken = await this.authenticateNativeAdmin();
    return `${result.stdout || ''}${result.stderr || ''}`.trim();
  }

  uniqueSlug(prefix = 'a2') {
    let slug = '';
    do {
      slug = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
    } while (this.slugs.has(slug));
    this.slugs.add(slug);
    return slug;
  }

  postPayload(overrides = {}) {
    return {
      title: 'A2 fixture post',
      slug: this.uniqueSlug(),
      content: '<p>fixture</p>',
      status: 'draft',
      author: this.authorId,
      ...overrides,
    };
  }

  async createPost(overrides = {}) {
    const response = await this.request('POST', '/api/collections/posts/records', {
      body: this.postPayload(overrides),
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `post create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async updatePost(id, data) {
    const response = await this.request('PATCH', `/api/collections/posts/records/${id}`, {
      body: data,
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `post update failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async getPost(id) {
    const response = await this.request('GET', `/api/collections/posts/records/${id}`, { token: this.nativeToken });
    assert.equal(response.status, 200, `post read failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async getPostAsAnonymous(id) {
    return this.request('GET', `/api/collections/posts/records/${id}`);
  }

  async listPosts(filter = '') {
    const query = filter ? `&filter=${encodeURIComponent(filter)}` : '';
    const response = await this.request('GET', `/api/collections/posts/records?perPage=200${query}`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `post list failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async listAuditLogs(filter) {
    const response = await this.request('GET', `/api/collections/audit_logs/records?perPage=200&filter=${encodeURIComponent(filter)}`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `audit list failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async getCollection(name) {
    const response = await this.request('GET', `/api/collections/${name}`, { token: this.nativeToken });
    assert.equal(response.status, 200, `collection read failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 调用被测钩子导出的发布逻辑，now 固定（UTC 或 PB 空格格式均可）。 */
  async runScheduledPublish(now) {
    const response = await this.request('POST', '/api/test/scheduled-publish/run', {
      body: now === undefined ? {} : { now },
      token: this.nativeToken,
      timeoutMs: 30000,
    });
    assert.equal(response.status, 200, `scheduled publish run failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 走 DAO 直接写入（AI 发文等内部写路径的同构替身）。 */
  async daoWrite({ id, status, scheduled_at, published_at }) {
    const response = await this.request('POST', '/api/test/scheduled-publish/dao-write', {
      body: { id, status, scheduled_at, published_at },
      token: this.nativeToken,
      timeoutMs: 30000,
    });
    assert.equal(response.status, 200, `dao write failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async waitFor(predicate, timeoutMs = 90000, intervalMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await predicate();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(intervalMs);
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
  }

  async readLogTail(maxLines = 160) {
    return readTail(this.logFile, maxLines);
  }

  async stop() {
    await this.stopSubject();
    if (!this.root) return;
    if (this.keep) {
      this.say(`kept temp dir: ${this.root}`);
      return;
    }
    await rm(this.root, { recursive: true, force: true });
  }
}
