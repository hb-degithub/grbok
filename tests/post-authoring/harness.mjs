// A1 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 设计约束（与既有 scripts/test-*-local 驱动一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口，邮件/网关能力全部关闭。
//   * 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
//     "no such table: _collections"（既有驱动已实证）。
//   * 被测 hooks 从仓库 pb_hooks/ 复制进临时实例，确保跑的是当前工作区代码；
//     tests/post-authoring/fixtures/ 追加进同一个 pb_hooks 副本。
//
// 由 scripts/test-post-authoring.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/post-authoring/` 时按内置候选路径解析。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, open, readFile, rm, writeFile, cp, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
export const ACCOUNT_PASSWORD = 'Test12345!';
export const NATIVE_ADMIN = { email: 'a1-native-admin@example.local', password: 'NativeTest12345!' };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = [
  // 注册顺序即文件名顺序：aa_ 探针先于被测 guard_post_fields.pb.js 执行，
  // 即使被测 hook 抛错也能留下身份证据。
  { source: path.join(HERE, 'fixtures', 'identity_probe.pb.js'), target: 'aa_post_authoring_probe.pb.js' },
  { source: path.join(HERE, 'fixtures', 'account_seed.pb.js'), target: 'post_authoring_fixture.pb.js' },
];

export function log(message) {
  process.stdout.write(message + '\n');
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
    TZ: 'UTC',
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

async function readTail(logFile, maxLines = 120) {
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
  const deadline = Date.now() + 90000;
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
  throw new Error(`PocketBase [${label}] did not become healthy within 90s\n${await readTail(logFile)}`);
}

export class PostAuthoringHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.POST_AUTHORING_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.nativeToken = '';
    this.ids = {};
    this.tokens = {};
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

    this.root = await mkdtemp(path.join(os.tmpdir(), 'post-authoring-'));
    this.say(`temp dir: ${this.root}${this.keep ? ' (kept)' : ''}`);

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
    this.port = await getFreePort();
    this.base = `http://127.0.0.1:${this.port}`;
    this.logFile = path.join(this.root, 'pocketbase.log');
    await cp(path.join(REPO_ROOT, 'pb_hooks'), path.join(this.root, 'pb_hooks'), { recursive: true });
    await cp(path.join(REPO_ROOT, 'pb_migrations'), path.join(this.root, 'pb_migrations'), { recursive: true });
    for (const fixture of FIXTURES) {
      const source = await readFile(fixture.source, 'utf8');
      assert.ok(source.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, fixture.source)}`);
      await writeFile(path.join(this.root, 'pb_hooks', fixture.target), source);
    }

    // 3) 原生 admin 用官方 CLI 写入同一数据目录（仅本地测试账号）。
    this.seedNativeAdmin();

    // 4) 启动被测实例并等待健康检查。
    this.child = await startInstance({
      bin: this.bin,
      root: this.root,
      port: this.port,
      hooksDir: path.join(this.root, 'pb_hooks'),
      migrationsDir: path.join(this.root, 'pb_migrations'),
      logFile: this.logFile,
      label: 'subject',
    });
    this.say(`ready: ${this.base}`);

    this.nativeToken = await this.authenticateNativeAdmin();
    await this.seedAccounts();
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
      `--dir=${path.join(this.root, 'pb_data')}`,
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

  async seedAccounts() {
    const accounts = [
      { key: 'author', role: 'author' },
      { key: 'admin', role: 'admin' },
      { key: 'reader', role: 'reader' },
    ];
    for (const account of accounts) {
      const email = `a1-${account.key}@example.local`;
      const seeded = await this.request('POST', '/api/test/post-authoring/seed-user', {
        body: { email, password: ACCOUNT_PASSWORD, role: account.role, name: `A1 ${account.key}` },
      });
      assert.equal(seeded.status, 200, `seed ${account.key} failed: ${seeded.status} ${seeded.text}`);
      assert.equal(seeded.json.role, account.role, `seeded role mismatch for ${account.key}`);
      assert.equal(seeded.json.verified, true, `seeded account ${account.key} must be email-verified`);
      assert.equal(seeded.json.passwordValid, true, `seeded account ${account.key} password hash invalid`);
      const auth = await this.request('POST', '/api/collections/users/auth-with-password', {
        body: { identity: email, password: ACCOUNT_PASSWORD },
      });
      assert.equal(auth.status, 200, `${account.key} login failed: ${auth.status} ${auth.text}`);
      assert.ok(auth.json && auth.json.token, `${account.key} login must return a token`);
      this.ids[account.key] = String(seeded.json.id);
      this.tokens[account.key] = String(auth.json.token);
    }
    this.say(`accounts: author=${this.ids.author} admin=${this.ids.admin} reader=${this.ids.reader}`);
  }

  uniqueSlug(prefix) {
    let slug = '';
    do {
      slug = `a1-${prefix}-${Math.random().toString(36).slice(2, 8)}`;
    } while (this.slugs.has(slug));
    this.slugs.add(slug);
    return slug;
  }

  postPayload(overrides = {}) {
    return {
      title: 'A1 fixture post',
      slug: this.uniqueSlug('fixture'),
      content: '<p>fixture</p>',
      status: 'draft',
      author: this.ids.author,
      ...overrides,
    };
  }

  async createPostAsNativeAdmin(overrides = {}) {
    const body = this.postPayload(overrides);
    const response = await this.request('POST', '/api/collections/posts/records', { body, token: this.nativeToken });
    assert.equal(response.status, 200, `native admin post create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async readPost(id) {
    const response = await this.request('GET', `/api/collections/posts/records/${id}`, { token: this.nativeToken });
    assert.equal(response.status, 200, `native admin post read failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async findPostsBySlug(slug) {
    const filter = encodeURIComponent(`slug='${slug}'`);
    const response = await this.request('GET', `/api/collections/posts/records?filter=${filter}&perPage=5`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `native admin post query failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async probeLines() {
    let text = '';
    try {
      text = await readFile(this.logFile, 'utf8');
    } catch {
      return [];
    }
    const prefix = '[post-authoring-probe] ';
    const lines = [];
    for (const line of text.split(/\r?\n/)) {
      const index = line.indexOf(prefix);
      if (index === -1) continue;
      try {
        lines.push(JSON.parse(line.slice(index + prefix.length)));
      } catch {
        /* ignore truncated writes */
      }
    }
    return lines;
  }

  async stop() {
    await stopChild(this.child);
    this.child = null;
    if (!this.root) return;
    if (this.keep) {
      this.say(`kept temp dir: ${this.root}`);
      return;
    }
    await rm(this.root, { recursive: true, force: true });
  }
}
