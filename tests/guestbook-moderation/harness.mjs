// B9 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 被测行为（计划 2026-11-28-backend-reliability-and-performance.md 第 71–75 行）：
//   * 创建留言时 ai_moderated / ai_verdict / ai_reason 由服务端初始化；
//   * 客户端传入的 status / ai_* 不得覆盖服务端值；
//   * 普通留言落库 pending，管理员创建直接 show；
//   * 管理员审核入口（/api/blog-admin/ai/guestbook/moderate）写回真实结论；
//   * 通过 PB 原生记录 API 与后台列表核对落库字段。
//
// 设计约束（与 tests/comment-edit-moderation、tests/mail-local 的装置一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口；邮件/网关关闭；
//     AI 只指向本进程内 127.0.0.1 的固定应答 stub。
//   * 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
//     "no such table: _collections"（既有驱动已实证）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/guestbook-moderation/fixtures/ 追加进同一个 pb_hooks 副本。
//
// 由 `node --test tests/guestbook-moderation/*.test.mjs` 直接运行；
// PB_BINARY 可指定二进制，默认探测 /tmp/o2-verify-tools/pb/pocketbase。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, open, readFile, rm, writeFile, cp, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
export const ACCOUNT_PASSWORD = 'Test12345!';
export const NATIVE_ADMIN = { email: 'b9-native-admin@example.local', password: 'NativeTest12345!' };
export const READER = { email: 'b9-reader@example.local', name: 'B9 Reader', role: 'reader', level: 1 };
export const SUPER_ADMIN = { email: 'b9-super-admin@example.local', name: 'B9 Super Admin', role: 'super_admin', level: 5 };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = [
  {
    source: path.join(HERE, 'fixtures', 'guestbook_moderation_fixture.pb.js'),
    target: 'zz_guestbook_moderation_fixture.pb.js',
  },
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

function baseEnv(port, aiPort) {
  return {
    ...process.env,
    // 仅本地测试 secret；永远不匹配生产。
    PB_ENCRYPTION_KEY: '0'.repeat(64),
    MAIL_HASH_SECRET: 'local-test-mail-hash-secret-000000000000',
    MAIL_INTERNAL_SECRET: 'local-test-mail-internal-secret-000000',
    MAIL_ARCHIVE_HMAC_SECRET: 'local-test-mail-archive-secret-0000000',
    ADMIN_AUTH_INTERNAL_SECRET: 'local-test-admin-internal-secret-000000',
    ADMIN_AUTH_HASH_SECRET: 'local-test-admin-hash-secret-00000000000000',
    ADMIN_AUTH_RP_ID: 'localhost',
    ADMIN_AUTH_ORIGIN: `http://127.0.0.1:${port}`,
    ADMIN_IP: '127.0.0.1',
    // 明确关闭全部外部投递/网关能力。
    MAIL_GATEWAY_ENABLED: 'false',
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    // AI 只允许回环 stub。
    AI_BASE_URL: `http://127.0.0.1:${aiPort}`,
    AI_API_KEY: 'local-test-ai-key',
    AI_MODEL: 'b9-moderation-stub',
    AI_ALLOWED_ORIGINS: `http://127.0.0.1:${aiPort}`,
    PUBLIC_SITE_URL: `http://127.0.0.1:${port}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${port}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${port}`,
    TZ: 'Asia/Shanghai',
    PB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function httpRequest(base, method, urlPath, { body, token, headers = {}, timeoutMs = 20000 } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (token) requestHeaders.authorization = token;
  const response = await fetch(base + urlPath, {
    method,
    headers: requestHeaders,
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

async function startInstance({ bin, root, port, hooksDir, migrationsDir, logFile, label, aiPort }) {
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
    env: baseEnv(port, aiPort),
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

/** 本地 OpenAI 兼容 stub：只按用户内容里的 B9_SPAM 标记返回 spam，其余 approve。 */
function startAiStub() {
  const requests = [];
  const server = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(raw || '{}'); } catch { payload = null; }
      requests.push({ url: req.url, body: payload });
      const content = String(
        payload && Array.isArray(payload.messages) && payload.messages.length
          ? payload.messages[payload.messages.length - 1].content
          : '',
      );
      const spam = content.indexOf('B9_SPAM') !== -1;
      const verdict = spam ? 'spam' : 'approve';
      const reason = spam ? '包含广告关键词' : '正常交流';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ verdict, reason }) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      if (!port) {
        reject(new Error('failed to allocate AI stub port'));
        return;
      }
      resolve({
        port,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function randomString(length, alphabet) {
  let out = '';
  const chars = alphabet || 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export class GuestbookHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.GUESTBOOK_MODERATION_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.nativeToken = '';
    this.users = {};
    this.ai = null;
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

    this.ai = await startAiStub();
    this.say(`ai stub: http://127.0.0.1:${this.ai.port}/chat/completions`);

    this.root = await mkdtemp(path.join(os.tmpdir(), 'guestbook-moderation-'));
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
      aiPort: this.ai.port,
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
    for (const fixture of FIXTURES) {
      const source = await readFile(fixture.source, 'utf8');
      assert.ok(source.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, fixture.source)}`);
      await writeFile(path.join(this.hooksDir, fixture.target), source);
    }

    // 3) 原生 admin 用官方 CLI 写入同一数据目录（仅本地测试账号）。
    this.seedNativeAdmin();

    // 4) 启动被测实例并等待健康检查。
    this.child = await startInstance({
      bin: this.bin,
      root: this.root,
      port: this.port,
      hooksDir: this.hooksDir,
      migrationsDir: this.migrationsDir,
      logFile: this.logFile,
      label: 'subject',
      aiPort: this.ai.port,
    });
    this.say(`ready: ${this.base}`);

    this.nativeToken = await this.authenticateNativeAdmin();
    this.users.reader = await this.seedUser(READER);
    this.users.superAdmin = await this.seedUser(SUPER_ADMIN);
    await this.configureAi();
  }

  async stop() {
    if (this.child) await stopChild(this.child);
    if (this.ai) await this.ai.close();
    if (this.root && !this.keep) await rm(this.root, { recursive: true, force: true });
    if (this.root && this.keep) this.say(`kept temp dir: ${this.root}`);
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

  async seedUser(user) {
    const seeded = await this.request('POST', '/api/test/guestbook-moderation/seed-user', {
      body: {
        email: user.email,
        password: ACCOUNT_PASSWORD,
        name: user.name,
        role: user.role,
        level: user.level,
      },
    });
    assert.equal(seeded.status, 200, `seed user failed: ${seeded.status} ${seeded.text}`);
    assert.equal(seeded.json.role, user.role, `seeded role mismatch: ${seeded.text}`);
    assert.equal(seeded.json.verified, true, 'seeded user must be email-verified');
    const auth = await this.request('POST', '/api/collections/users/auth-with-password', {
      body: { identity: user.email, password: ACCOUNT_PASSWORD },
    });
    assert.equal(auth.status, 200, `user login failed: ${auth.status} ${auth.text}`);
    assert.ok(auth.json && auth.json.token, 'user login must return a token');
    this.say(`user: ${seeded.json.id} <${user.email}> role ${user.role}`);
    return {
      id: String(seeded.json.id),
      token: String(auth.json.token),
      email: user.email,
      name: user.name,
      role: user.role,
    };
  }

  async configureAi() {
    const configured = await this.request('POST', '/api/test/guestbook-moderation/ai-settings', {
      body: {
        baseUrl: `http://127.0.0.1:${this.ai.port}`,
        model: 'b9-moderation-stub',
        timeoutSeconds: 10,
      },
    });
    assert.equal(configured.status, 200, `configure ai failed: ${configured.status} ${configured.text}`);
  }

  /** 清空 guestbook 限流桶，保证用例之间互不影响；不修改策略阈值。 */
  async resetRate() {
    const response = await this.request('POST', '/api/test/guestbook-moderation/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
  }

  /** 为指定用户铸造一条真实 step-up 会话，返回可直接使用的请求头。 */
  async mintStepUp(user) {
    const selector = randomString(24, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-');
    const rawSecret = randomString(43, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-');
    const clientSession = `b9-session-${randomString(32)}`;
    const fingerprint = randomString(40, '0123456789abcdef');
    const userAgent = 'B9-Harness/1.0';
    const minted = await this.request('POST', '/api/test/guestbook-moderation/step-up', {
      body: { selector, rawSecret, clientSession, fingerprint, userAgent, userId: user.id },
    });
    assert.equal(minted.status, 200, `mint step-up failed: ${minted.status} ${minted.text}`);
    return {
      'X-Admin-Step-Up': `v1.${selector}.${rawSecret}`,
      'X-Admin-Session': clientSession,
      'X-Browser-Fingerprint': fingerprint,
      'User-Agent': userAgent,
    };
  }

  async createGuestbook({ nickname = 'B9 Reader', content = 'B9 普通留言', token, extra = {}, headers = {} } = {}) {
    return this.request('POST', '/api/collections/guestbook_messages/records', {
      token,
      headers,
      body: { nickname, content, ...extra },
    });
  }

  /** PB 原生记录 API（原生 admin token 不受集合规则限制）。 */
  async nativeRecord(id) {
    const response = await this.request('GET', `/api/collections/guestbook_messages/records/${encodeURIComponent(id)}`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `native record read failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 后台列表视图（原生 admin）；用于核对「后台所见状态」。 */
  async nativeList(filter = '') {
    const query = filter ? `?perPage=200&filter=${encodeURIComponent(filter)}` : '?perPage=200';
    const response = await this.request('GET', `/api/collections/guestbook_messages/records${query}`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `native list failed: ${response.status} ${response.text}`);
    return response.json.items || [];
  }

  /** 管理员审核入口：真实 step-up + 本地 AI stub。 */
  async moderateGuestbook(id) {
    const headers = await this.mintStepUp(this.users.superAdmin);
    return this.request('POST', '/api/blog-admin/ai/guestbook/moderate', {
      token: this.users.superAdmin.token,
      headers,
      body: { message_id: id },
    });
  }

  async readLog() {
    return readTail(this.logFile);
  }
}
