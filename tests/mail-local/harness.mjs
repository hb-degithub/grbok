// B7 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 被测行为：pb_hooks/lib/comment_verification.js 的发码事务（旧码替换 + 新码保存 +
// mail_outbox 入队原子化）、queued/limited/异常三态、以及 x 入队到渲染与本地收件箱的
// 贯通（mail_outbox.processBatch -> mail_gateway -> 本地 HTTP 收件箱）。
//
// 设计约束：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口；邮件出口只有本进程内的本地收件箱，
//     不配置 SMTP、不读取 .env。
//   * 全新数据目录先以空 hooks/迁移目录引导一次（否则 001 迁移会报
//     "no such table: _collections"，既有驱动已实证）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/mail-local/verification_flow_fixture.pb.js 追加进同一个 pb_hooks 副本。
//   * 限流桶在每个用例前由夹具清零（commercial 策略不改），保证用例之间互不影响。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { access, cp, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
const FIXTURE = path.join(HERE, 'verification_flow_fixture.pb.js');
const FIXTURE_TARGET = 'verification_flow_fixture.pb.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function log(message) {
  process.stdout.write(message + '\n');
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
    `PocketBase ${PB_VERSION} binary not found. Pass MAIL_LOCAL_PB_BINARY / PB_BINARY or set one of: `
    + `${candidatePbBinaries('').join(', ')}, and "pocketbase" on PATH.`,
  );
}

export function pbVersion(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.status !== 0) throw new Error(`"${bin} --version" exited ${result.status}: ${output}`);
  return output;
}

/** 从 PB 错误响应里提取业务错误码（ApiError 的 data.code 可能是对象或字符串）。 */
export function errorCodeOf(json) {
  if (!json || typeof json !== 'object') return null;
  const data = json.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const entry = data.code;
    if (typeof entry === 'string' && entry) return entry;
    if (entry && typeof entry === 'object' && typeof entry.code === 'string' && entry.code) return entry.code;
  }
  if (typeof json.message === 'string') {
    const match = /^([A-Z][A-Z0-9_]{3,}):/.exec(json.message);
    if (match) return match[1];
  }
  return null;
}

/** PB date 字段返回 "YYYY-MM-DD HH:MM:SS.sssZ"；统一成可解析的 ISO 再比较。 */
export function dateMillis(value) {
  const text = String(value || '').trim();
  if (!text) return NaN;
  return new Date(text.replace(' ', 'T')).getTime();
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

/**
 * 本地收件箱：模拟 admin-auth 邮件网关的 /internal/mail/send 内网接口。
 * 只记录 mail_gateway.send() 实际发出的 envelope，不投递到任何外部地址。
 */
export async function startLocalInbox() {
  const messages = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== 'POST' || req.url !== '/internal/mail/send') {
        send(404, { ok: false, error: { code: 'INTERNAL_ERROR', retryable: false } });
        return;
      }
      let body = null;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        body = null;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        send(400, { ok: false, error: { code: 'PAYLOAD_INVALID', retryable: false } });
        return;
      }
      messages.push({ receivedAt: new Date().toISOString(), body });
      send(200, { ok: true, requestId: String(body.requestId || 'local-inbox-request') });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  assert.ok(port > 0, 'local inbox failed to bind a loopback port');
  return {
    port,
    messages,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function baseEnv(pbPort, inboxPort) {
  return {
    ...process.env,
    // 仅本地测试 secret；永远不匹配生产。
    PB_ENCRYPTION_KEY: '0'.repeat(64),
    MAIL_HASH_SECRET: 'local-test-mail-hash-secret-000000000000',
    MAIL_INTERNAL_SECRET: 'local-test-mail-internal-secret-000000',
    MAIL_ARCHIVE_HMAC_SECRET: 'local-test-mail-archive-secret-0000000',
    ADMIN_AUTH_INTERNAL_SECRET: 'local-test-admin-internal-secret-000000',
    ADMIN_AUTH_RP_ID: 'localhost',
    ADMIN_AUTH_ORIGIN: `http://127.0.0.1:${pbPort}`,
    // 唯一出口：本地收件箱（回环），不配置 SMTP / 外部网关。
    MAIL_GATEWAY_ENABLED: 'true',
    MAIL_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${inboxPort}`,
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    PUBLIC_SITE_URL: `http://127.0.0.1:${pbPort}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${pbPort}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${pbPort}`,
    TZ: 'Asia/Shanghai',
    PB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
  };
}

async function httpRequest(base, method, urlPath, { body, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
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

async function startInstance({ bin, root, port, hooksDir, migrationsDir, logFile, inboxPort, label }) {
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
    // 测试夹具会临时修改 mail_outbox.recipient 的唯一索引以制造队列写失败；
    // 关闭 automigrate，避免这次 schema 变更被写成迁移文件/记录。
    '--automigrate=false',
    // 关闭 dev 模式的 SQL/记录级日志：生产同样 --dev=false，日志验收才有意义。
    '--dev=false',
  ], {
    cwd: root,
    env: baseEnv(port, inboxPort),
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

export class MailLocalHarness {
  constructor({ pbBinary = process.env.MAIL_LOCAL_PB_BINARY, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.MAIL_LOCAL_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.inbox = null;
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

    this.inbox = await startLocalInbox();
    this.say(`local inbox: 127.0.0.1:${this.inbox.port}`);

    this.root = await mkdtemp(path.join(os.tmpdir(), 'mail-local-b7-'));
    this.say(`temp dir: ${this.root}${this.keep ? ' (kept)' : ''}`);

    // 1) 同一 pb_data，先用空 hooks/迁移目录引导系统表。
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
      inboxPort: this.inbox.port,
      label: 'bootstrap',
    });
    await stopChild(bootstrapChild);
    await rm(path.join(this.root, '_bootstrap_empty'), { recursive: true, force: true });

    // 2) 复制当前工作区 hooks + 迁移，再追加测试夹具。
    this.port = await getFreePort();
    this.base = `http://127.0.0.1:${this.port}`;
    this.logFile = path.join(this.root, 'pocketbase.log');
    const hooksDir = path.join(this.root, 'pb_hooks');
    const migrationsDir = path.join(this.root, 'pb_migrations');
    await cp(path.join(REPO_ROOT, 'pb_hooks'), hooksDir, { recursive: true });
    await cp(path.join(REPO_ROOT, 'pb_migrations'), migrationsDir, { recursive: true });
    const fixture = await readFile(FIXTURE, 'utf8');
    assert.ok(fixture.length > 0, `fixture is empty: ${path.relative(REPO_ROOT, FIXTURE)}`);
    await writeFile(path.join(hooksDir, FIXTURE_TARGET), fixture);

    // 3) 启动被测实例（真实迁移全部应用）并等待健康检查。
    this.child = await startInstance({
      bin: this.bin,
      root: this.root,
      port: this.port,
      hooksDir,
      migrationsDir,
      logFile: this.logFile,
      inboxPort: this.inbox.port,
      label: 'subject',
    });
    this.say(`ready: ${this.base}`);
  }

  async stop() {
    await stopChild(this.child);
    this.child = null;
    if (this.inbox) {
      await this.inbox.close();
      this.inbox = null;
    }
    if (this.root && !this.keep) {
      await rm(this.root, { recursive: true, force: true });
    } else if (this.root) {
      this.say(`kept: ${this.root}`);
    }
  }

  async request(method, urlPath, options = {}) {
    return httpRequest(this.base, method, urlPath, options);
  }

  async readLog() {
    return readFile(this.logFile, 'utf8');
  }

  inboxMessages() {
    return this.inbox ? this.inbox.messages.slice() : [];
  }

  inboxFor(email) {
    return this.inboxMessages().filter((message) => String(message.body && message.body.to || '').toLowerCase() === String(email).toLowerCase());
  }

  async resetRate() {
    const response = await this.request('POST', '/api/test/mail-local/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async fillQuota(policyKey) {
    const response = await this.request('POST', '/api/test/mail-local/fill-quota', { body: { policyKey } });
    assert.equal(response.status, 200, `fill-quota failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async setOutboxFailure(enabled, email = '') {
    const response = await this.request('POST', '/api/test/mail-local/outbox-failure', {
      body: { enabled: Boolean(enabled), email },
    });
    assert.equal(response.status, 200, `outbox-failure failed: ${response.status} ${response.text}`);
    assert.equal(response.json.enabled, Boolean(enabled), `outbox-failure flag mismatch: ${response.text}`);
    return response.json;
  }

  async seedComment(email, content) {
    const response = await this.request('POST', '/api/test/mail-local/seed-comment', { body: { email, content } });
    assert.equal(response.status, 200, `seed-comment failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async state(email) {
    const query = email ? `?email=${encodeURIComponent(email)}` : '';
    const response = await this.request('GET', `/api/test/mail-local/state${query}`);
    assert.equal(response.status, 200, `state failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async sendCode(email, commentId) {
    return this.request('POST', '/api/comments/verification/send', { body: { email, comment_id: commentId } });
  }

  async editComment(commentId, email, content, verificationCode) {
    return this.request('POST', `/api/comments/${encodeURIComponent(commentId)}/edit`, {
      body: { content, author_email: email, verification_code: verificationCode },
    });
  }

  async drainOutbox(limit = 10) {
    const response = await this.request('POST', '/api/test/mail-local/drain-outbox', { body: { limit } });
    assert.equal(response.status, 200, `drain-outbox failed: ${response.status} ${response.text}`);
    return response.json.summary;
  }
}
