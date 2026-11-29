// B8 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 被测行为：人工回复（comments 创建请求钩子）、已批准 AI 草稿（comments 更新请求
// 钩子）与全自动回复（ai_comment_worker.processOneReply -> notifyReplyAuthor）三
// 条路径在 mail_outbox 入队前的父评论引用组装；父记录缺失与入队异常的区分；以及
// mail_outbox 队列字段 500 长度契约。
//
// 设计约束：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口；邮件出口只有本进程内的本地收件箱，
//     AI 出口只有本进程内的 mock OpenAI 兼容端点（AI_ALLOWED_ORIGINS 精确放行）。
//   * 全新数据目录先以空 hooks/迁移目录引导一次（PB 0.22 首次启动需要系统表）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，保证跑的是当前工作区代码；
//     tests/mail-reply-ref/reply_reference_fixture.pb.js 追加进同一个 pb_hooks 副本。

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
const FIXTURE = path.join(HERE, 'reply_reference_fixture.pb.js');
const FIXTURE_TARGET = 'reply_reference_fixture.pb.js';

export const REPLY_PASSWORD = 'B8LocalPass123!';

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
    `PocketBase ${PB_VERSION} binary not found. Pass PB_BINARY or set one of: `
    + `${candidatePbBinaries('').join(', ')}, and "pocketbase" on PATH.`,
  );
}

export function pbVersion(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.status !== 0) throw new Error(`"${bin} --version" exited ${result.status}: ${output}`);
  return output;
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

/** 本地收件箱：模拟 admin-auth 邮件网关的 /internal/mail/send 内网接口。 */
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

/**
 * 本地 mock OpenAI 兼容端点：只接受 /chat/completions，返回固定回复文本。
 * 用于全自动回复路径，避免真实 API 额度与不可控内容。
 */
export async function startMockLlm() {
  const requests = [];
  const replyText = '感谢你的留言，这是 B8 全自动回复。';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== 'POST' || String(req.url || '') !== '/chat/completions') {
        send(404, { error: { message: 'not found' } });
        return;
      }
      let body = null;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        body = null;
      }
      requests.push({ receivedAt: new Date().toISOString(), body });
      send(200, {
        id: 'b8-mock-completion',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  assert.ok(port > 0, 'mock LLM failed to bind a loopback port');
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    replyText,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function baseEnv(pbPort, inboxPort, llmPort) {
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
    // 唯一邮件出口：本地收件箱（回环），不配置 SMTP / 外部网关。
    MAIL_GATEWAY_ENABLED: 'true',
    MAIL_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${inboxPort}`,
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    // AI 出口只有本进程 mock 端点；origin 白名单精确等于它。
    AI_ALLOWED_ORIGINS: `http://127.0.0.1:${llmPort}`,
    AI_API_KEY: 'local-test-ai-key',
    PUBLIC_SITE_URL: `http://127.0.0.1:${pbPort}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${pbPort}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${pbPort}`,
    TZ: 'Asia/Shanghai',
    PB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
  };
}

async function httpRequest(base, method, urlPath, { body, token, timeoutMs = 20000 } = {}) {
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

async function startInstance({ bin, root, port, hooksDir, migrationsDir, logFile, inboxPort, llmPort, label }) {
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
    // 夹具会临时修改 mail_outbox.recipient 的唯一索引以制造队列写失败；
    // 关闭 automigrate，避免这次 schema 变更被写成迁移文件/记录。
    '--automigrate=false',
    // 关闭 dev 模式的 SQL/记录级日志：生产同样 --dev=false，日志验收才有意义。
    '--dev=false',
  ], {
    cwd: root,
    env: baseEnv(port, inboxPort, llmPort),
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

export class MailReplyRefHarness {
  constructor({ pbBinary = process.env.MAIL_REPLY_REF_PB_BINARY, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.MAIL_REPLY_REF_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.inbox = null;
    this.llm = null;
    this.admin = null;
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
    this.llm = await startMockLlm();
    this.say(`mock llm: ${this.llm.baseUrl}`);

    this.root = await mkdtemp(path.join(os.tmpdir(), 'mail-reply-ref-b8-'));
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
      llmPort: this.llm.port,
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
      llmPort: this.llm.port,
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
    if (this.llm) {
      await this.llm.close();
      this.llm = null;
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

  get llmBaseUrl() {
    return this.llm ? this.llm.baseUrl : '';
  }

  get llmReplyText() {
    return this.llm ? this.llm.replyText : '';
  }

  llmRequestCount() {
    return this.llm ? this.llm.requests.length : 0;
  }

  inboxMessages() {
    return this.inbox ? this.inbox.messages.slice() : [];
  }

  inboxFor(email) {
    const target = String(email).toLowerCase();
    return this.inboxMessages().filter((message) => String(message.body && message.body.to || '').toLowerCase() === target);
  }

  async resetRate() {
    const response = await this.request('POST', '/api/test/mail-reply-ref/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 场景准备：文章 + 父评论作者（通知开关可控）+ 父评论 + 回复者账号。 */
  async scenario({ parentContent, parentNotify = true } = {}) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/scenario', {
      body: { parentContent, parentNotify },
    });
    assert.equal(response.status, 200, `scenario failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async login(email, password = REPLY_PASSWORD) {
    const response = await this.request('POST', '/api/collections/users/auth-with-password', {
      body: { identity: email, password },
    });
    assert.equal(response.status, 200, `user login failed for ${email}: ${response.status} ${response.text}`);
    return response.json.token;
  }

  async ensureAdmin() {
    if (this.admin) return this.admin;
    const response = await this.request('POST', '/api/test/mail-reply-ref/admin', { body: {} });
    assert.equal(response.status, 200, `admin fixture failed: ${response.status} ${response.text}`);
    const credentials = response.json;
    const login = await this.request('POST', '/api/admins/auth-with-password', {
      body: { identity: credentials.email, password: credentials.password },
    });
    assert.equal(login.status, 200, `admin login failed: ${login.status} ${login.text}`);
    this.admin = { ...credentials, token: login.json.token };
    return this.admin;
  }

  async createComment(token, body) {
    return this.request('POST', '/api/collections/comments/records', { body, token });
  }

  async updateComment(token, id, body) {
    return this.request('PATCH', `/api/collections/comments/records/${encodeURIComponent(id)}`, { body, token });
  }

  async seedAiDraft({ parentId, content }) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/seed-ai-draft', {
      body: { parentId, content },
    });
    assert.equal(response.status, 200, `seed-ai-draft failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async workerReply({ commentId }) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/worker-reply', {
      body: { commentId, baseUrl: this.llmBaseUrl },
      timeoutMs: 30000,
    });
    assert.equal(response.status, 200, `worker-reply failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async enqueueParent({ parentContent, contentLength = 7 }) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/enqueue-parent', {
      body: { parentContent, contentLength },
    });
    assert.equal(response.status, 200, `enqueue-parent failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async deleteComment(id) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/delete-comment', { body: { id } });
    assert.equal(response.status, 200, `delete-comment failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async setParent(id, parentId) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/set-parent', { body: { id, parentId } });
    assert.equal(response.status, 200, `set-parent failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async notifyStale({ commentId, replyId }) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/notify-stale', {
      body: { commentId, replyId },
    });
    assert.equal(response.status, 200, `notify-stale failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async state() {
    const response = await this.request('GET', '/api/test/mail-reply-ref/state');
    assert.equal(response.status, 200, `state failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async drainOutbox(limit = 20) {
    const response = await this.request('POST', '/api/test/mail-reply-ref/drain-outbox', { body: { limit } });
    assert.equal(response.status, 200, `drain-outbox failed: ${response.status} ${response.text}`);
    return response.json.summary;
  }

  async setOutboxFailure(enabled, email = '') {
    const response = await this.request('POST', '/api/test/mail-reply-ref/outbox-failure', {
      body: { enabled: Boolean(enabled), email },
    });
    assert.equal(response.status, 200, `outbox-failure failed: ${response.status} ${response.text}`);
    assert.equal(response.json.enabled, Boolean(enabled), `outbox-failure flag mismatch: ${response.text}`);
    return response.json;
  }
}
