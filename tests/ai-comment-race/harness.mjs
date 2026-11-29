// A5 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 被测行为（计划 2026-11-28 后端可靠性与性能 §5）：
//   * 模型等待期间不持有写事务：先读快照 → 事务外调用模型 → 短事务写回；
//   * 写回前重读状态/正文/删除标记，人工已修改或删除则丢弃旧 AI 结果；
//   * 回复创建与父评论 ai_replied 同事务且查重，通知只由真正插入者入队一次；
//   * 覆盖人工编辑/审核与 cron 并发的竞态。
//
// 设计约束（与 tests/comment-edit-moderation、tests/mail-reply-ref 一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口。邮件出口关闭；AI 出口只有本进程内
//     可控（可暂停/可失败）的 OpenAI 兼容 mock 端点，AI_ALLOWED_ORIGINS 精确放行它。
//   * 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
//     "no such table: _collections"（既有驱动已实证）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/ai-comment-race/fixtures/ 追加进同一个 pb_hooks 副本。
//
// 由 scripts/test-ai-comment-race.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/ai-comment-race/` 时按内置候选路径解析。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, open, readFile, rm, writeFile, cp, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PB_VERSION = '0.22.48';
export const ACCOUNT_PASSWORD = 'Test12345!';
export const NATIVE_ADMIN = { email: 'a5-native-admin@example.local', password: 'NativeTest12345!' };
// 非信任作者（Lv1）：开启审核时编辑/创建都会进入 pending。
export const READER = { email: 'a5-reader@example.local', name: 'A5 Reader', level: 1 };
// 既有可信策略：Lv3+ 评论免审核（validate_comment.pb.js 的既有规则）。
export const TRUSTED = { email: 'a5-trusted@example.local', name: 'A5 Trusted', level: 3 };
export const VERIFICATION_CODE = '246810';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = [
  {
    source: path.join(HERE, 'fixtures', 'ai_comment_race_fixture.pb.js'),
    target: 'zz_ai_comment_race_fixture.pb.js',
  },
];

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

/**
 * 可暂停的 OpenAI 兼容 mock 端点（A5 的“模型替身”）。
 *
 * 控制面（与 chat 端点同一个回环 server，只用于测试进程）：
 *   POST /__control/mode    {hold, fail}   hold=true 时新请求挂起，fail=true 直接 500
 *   POST /__control/release                放行全部挂起请求（按到达顺序返回固定回复）
 *   GET  /__control/state                  {arrivals, waiting, hold, fail}
 *
 * 时序测试靠 arrivals 判断“worker 已经进入模型等待”，靠 release 决定“模型何时返回”；
 * 不依赖 sleep 猜时间窗口。
 */
export async function startPausableLlm() {
  const state = {
    hold: false,
    fail: false,
    arrivals: 0,
    settled: 0,
    requests: [],
    waiting: [],
    replyText: '感谢你的分享，这条回复由 A5 mock 模型生成。',
    verdict: 'approve',
    reason: 'A5 mock 判定通过',
  };

  const completion = (body) => {
    const messages = Array.isArray(body && body.messages) ? body.messages : [];
    const joined = messages.map((m) => String((m && m.content) || '')).join('\n');
    if (joined.includes('"verdict"')) {
      return JSON.stringify({ verdict: state.verdict, reason: state.reason });
    }
    return state.replyText;
  };

  const sendCompletion = (res, body) => {
    state.settled += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'a5-mock-completion',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: completion(body) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 12, total_tokens: 24 },
    }));
  };

  const sendFailure = (res) => {
    state.settled += 1;
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'A5 mock upstream failure' } }));
  };

  // 放行/直接响应都按“当前 fail 开关”决定成功还是 500：
  // 用例可以在挂起期间把 fail 打开，模拟“模型在人工操作之后失败返回”。
  const respond = (res, body) => {
    if (state.fail) sendFailure(res);
    else sendCompletion(res, body);
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = String(req.url || '');
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (url === '/__control/state' && req.method === 'GET') {
        json(200, { arrivals: state.arrivals, settled: state.settled, waiting: state.waiting.length, hold: state.hold, fail: state.fail });
        return;
      }
      if (url === '/__control/mode' && req.method === 'POST') {
        let body = null;
        try { body = JSON.parse(raw || '{}'); } catch { body = null; }
        if (!body || typeof body !== 'object') { json(400, { error: 'invalid body' }); return; }
        if (typeof body.hold === 'boolean') state.hold = body.hold;
        if (typeof body.fail === 'boolean') state.fail = body.fail;
        json(200, { hold: state.hold, fail: state.fail });
        return;
      }
      if (url === '/__control/release' && req.method === 'POST') {
        const released = state.waiting.splice(0, state.waiting.length);
        for (const entry of released) respond(entry.res, entry.body);
        json(200, { released: released.length });
        return;
      }
      if (req.method !== 'POST' || url !== '/chat/completions') {
        json(404, { error: { message: 'not found' } });
        return;
      }
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch { body = null; }
      state.arrivals += 1;
      state.requests.push({ receivedAt: new Date().toISOString(), body, held: state.hold, fail: state.fail });
      if (state.fail) {
        sendFailure(res);
        return;
      }
      if (state.hold) {
        state.waiting.push({ res, body });
        return;
      }
      sendCompletion(res, body);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  assert.ok(port > 0, 'mock llm failed to bind a loopback port');

  const base = `http://127.0.0.1:${port}`;
  const control = async (method, urlPath, body) => {
    const response = await fetch(base + urlPath, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return response.json();
  };

  return {
    port,
    baseUrl: base,
    state,
    get replyText() { return state.replyText; },
    setVerdict(verdict, reason) {
      state.verdict = verdict;
      if (reason !== undefined) state.reason = reason;
    },
    setReplyText(text) { state.replyText = text; },
    async hold(on = true) { return control('POST', '/__control/mode', { hold: on }); },
    async fail(on = true) { return control('POST', '/__control/mode', { fail: on }); },
    async release() { return control('POST', '/__control/release'); },
    async status() { return control('GET', '/__control/state'); },
    /**
     * 等到“自 since 基线之后又有 count 个模型请求到达、且都还挂在等待队列里”。
     *
     * arrivals 是整轮套件的累计值，直接比较绝对值会被前序用例污染（2026-11-29 实测：
     * release 时请求还没到达，调用方白等 30s 模型超时）。因此必须传 since 基线，
     * 并且同时要求 waiting >= count —— 保证 release 能真正放行这一次的请求。
     */
    async waitForArrivals(count, { since = 0, timeoutMs = 20000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const snapshot = await this.status();
        if (snapshot.arrivals >= since + count && snapshot.waiting >= count) return snapshot;
        await sleep(25);
      }
      const snapshot = await this.status().catch(() => null);
      throw new Error(
        `mock llm did not hold ${count} new request(s) within ${timeoutMs}ms (state=${JSON.stringify(snapshot)})`,
      );
    },

    /** 清掉可能残留的挂起请求（用例隔离），返回被清掉的个数。 */
    async drain() {
      await this.hold(false);
      const released = await this.release();
      return released.released;
    },
    close: () => new Promise((resolve) => {
      for (const entry of state.waiting.splice(0, state.waiting.length)) {
        try { entry.res.destroy(); } catch { /* ignore */ }
      }
      server.close(() => resolve());
    }),
  };
}

function baseEnv(port, llmPort) {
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
    // 邮件只入队，不配置任何出口（投递由 B8/B7 用例覆盖）。
    MAIL_GATEWAY_ENABLED: 'false',
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    // AI 出口只有本进程 mock 端点；origin 白名单精确等于它。
    AI_ALLOWED_ORIGINS: `http://127.0.0.1:${llmPort}`,
    AI_API_KEY: 'local-test-ai-key',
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

async function startInstance({ bin, root, port, hooksDir, migrationsDir, logFile, llmPort, label }) {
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
    env: baseEnv(port, llmPort),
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

export class AiCommentRaceHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.AI_COMMENT_RACE_KEEP === '1';
    this.logger = logger;
    this.bin = '';
    this.version = '';
    this.root = '';
    this.port = 0;
    this.base = '';
    this.logFile = '';
    this.child = null;
    this.llm = null;
    this.nativeToken = '';
    this.users = {};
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

    this.llm = await startPausableLlm();
    this.say(`mock llm: ${this.llm.baseUrl} (pausable)`);

    this.root = await mkdtemp(path.join(os.tmpdir(), 'ai-comment-race-'));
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
      llmPort: this.llm.port,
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
      llmPort: this.llm.port,
      label: 'subject',
    });
    this.say(`ready: ${this.base}`);

    this.nativeToken = await this.authenticateNativeAdmin();
    this.users.reader = await this.seedUser(READER);
    this.users.trusted = await this.seedUser(TRUSTED);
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
    const seeded = await this.request('POST', '/api/test/ai-comment-race/seed-user', {
      body: {
        email: user.email,
        password: ACCOUNT_PASSWORD,
        name: user.name,
        level: user.level,
        notifyReply: user.notifyReply !== false,
      },
    });
    assert.equal(seeded.status, 200, `seed user failed: ${seeded.status} ${seeded.text}`);
    assert.equal(seeded.json.level, user.level, `seeded level mismatch: ${seeded.text}`);
    assert.equal(seeded.json.verified, true, 'seeded user must be email-verified');
    const auth = await this.request('POST', '/api/collections/users/auth-with-password', {
      body: { identity: user.email, password: ACCOUNT_PASSWORD },
    });
    assert.equal(auth.status, 200, `user login failed: ${auth.status} ${auth.text}`);
    this.say(`user: ${seeded.json.id} <${user.email}> level ${user.level}`);
    return {
      id: String(seeded.json.id),
      token: String(auth.json.token),
      email: user.email,
      name: user.name,
      level: user.level,
    };
  }

  uniqueSlug(prefix = 'a5') {
    let slug = '';
    do {
      slug = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
    } while (this.slugs.has(slug));
    this.slugs.add(slug);
    return slug;
  }

  /** 清空限流桶（用例隔离；不修改策略/阈值）。 */
  async resetRate() {
    const response = await this.request('POST', '/api/test/ai-comment-race/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 原生 admin 直接建已发布文章（绕过 posts 集合规则，用于构造评论目标）。 */
  async createPost(overrides = {}) {
    const body = {
      title: 'A5 fixture post',
      slug: this.uniqueSlug(),
      content: '<p>fixture</p>',
      status: 'published',
      author: this.users.trusted.id,
      ...overrides,
    };
    const response = await this.request('POST', '/api/collections/posts/records', {
      body,
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `post create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async deletePost(id) {
    const response = await this.request('DELETE', `/api/collections/posts/records/${encodeURIComponent(id)}`, {
      token: this.nativeToken,
    });
    assert.ok([200, 204].includes(response.status), `post delete failed: ${response.status} ${response.text}`);
    return response;
  }

  /** 夹具 DAO 直接写入评论（绕过请求钩子；status/deleted/ai 字段均可指定）。 */
  async createComment(options = {}) {
    const response = await this.request('POST', '/api/test/ai-comment-race/comment', {
      body: {
        postId: options.postId,
        parentId: options.parentId || '',
        status: options.status || 'approved',
        deleted: options.deleted === true,
        content: options.content || 'A5 dao comment',
        authorName: options.authorName || 'A5 DAO',
        authorEmail: options.authorEmail || '',
        authorUserId: options.authorUserId || '',
        isAi: options.isAi === true,
        aiModerated: options.aiModerated === true,
        aiVerdict: options.aiVerdict || '',
        aiReason: options.aiReason || '',
        aiReplied: options.aiReplied === true,
      },
    });
    assert.equal(response.status, 200, `dao comment failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 夹具读取原始评论（含 status/deleted/ai 字段），用于“落库证据”。 */
  async rawComment(id) {
    const response = await this.request('GET', `/api/test/ai-comment-race/comment?id=${encodeURIComponent(id)}`);
    assert.equal(response.status, 200, `raw comment failed: ${response.status} ${response.text}`);
    return response.json.comment;
  }

  /** 把评论的 created 改成很久以前（录制 backlog 分支）。 */
  async ageComment(id, isoTimestamp = '2020-01-01 00:00:00.000Z') {
    const response = await this.request('POST', '/api/test/ai-comment-race/age', {
      body: { id, created: isoTimestamp },
    });
    assert.equal(response.status, 200, `age comment failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** AI 子评论（worker 生成的真实回复）。 */
  async aiChildren(parentId) {
    const response = await this.request(
      'GET',
      `/api/test/ai-comment-race/ai-children?parentId=${encodeURIComponent(parentId)}`,
    );
    assert.equal(response.status, 200, `ai-children failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** mail_outbox 行（dedupeKey 前缀过滤），用于“通知只入队一次”的证据。 */
  async outboxRows(prefix = 'comment_reply:') {
    const response = await this.request(
      'GET',
      `/api/test/ai-comment-race/outbox?prefix=${encodeURIComponent(prefix)}`,
    );
    assert.equal(response.status, 200, `outbox read failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 写 ai_settings；enabled=false 时清成 no-op，避免每分钟 cron 干扰其它用例。 */
  async setAiSettings({ enabled = true, commentMode = 'full_auto' } = {}) {
    const response = await this.request('POST', '/api/test/ai-comment-race/ai-settings', {
      body: {
        enabled,
        commentMode,
        baseUrl: this.llm.baseUrl,
        model: 'a5-mock-model',
        timeoutSeconds: 30,
      },
    });
    assert.equal(response.status, 200, `ai settings failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 写入一次性邮箱验证码（编辑/删除入口只校验 verificationCodes）。 */
  async issueCode(email, code = VERIFICATION_CODE) {
    const response = await this.request('POST', '/api/test/ai-comment-race/code', {
      body: { email, code },
    });
    assert.equal(response.status, 200, `issue code failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 走真实编辑端点（A4 语义：正文变化后按策略复审）。 */
  async editComment({ id, content, email, code = VERIFICATION_CODE }) {
    await this.resetRate();
    return this.request('POST', `/api/comments/${encodeURIComponent(id)}/edit`, {
      body: { content, author_email: email, verification_code: code },
      timeoutMs: 20000,
    });
  }

  /** 走真实删除端点（软删除 deleted=true）。 */
  async deleteComment({ id, email, code = VERIFICATION_CODE }) {
    await this.resetRate();
    return this.request('POST', `/api/comments/${encodeURIComponent(id)}/delete`, {
      body: { author_email: email, verification_code: code },
      timeoutMs: 20000,
    });
  }

  /** 人工审核动作（原生 admin 走记录 API；request 钩子只允许改 status）。 */
  async moderateAsHuman(id, status) {
    const response = await this.request('PATCH', `/api/collections/comments/records/${encodeURIComponent(id)}`, {
      body: { status },
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `human moderation failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** worker 单条回复（管理员手动触发语义：cutoff=-1）。 */
  async workerReply({ commentId, mode = 'full_auto', force = false, cutoffMs = -1 }) {
    const response = await this.request('POST', '/api/test/ai-comment-race/worker-reply', {
      body: { commentId, mode, force, cutoffMs, baseUrl: this.llm.baseUrl },
      timeoutMs: 60000,
    });
    assert.equal(response.status, 200, `worker reply failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /**
   * 用“模型前就已过期”的快照调用 processOneReply：
   * 夹具先读出旧记录，再模拟并发的人工删除/编辑，然后把旧记录传给 worker。
   * 用于证明跳过/失败分支也不会把过时父记录写回库。
   */
  async workerReplyStale({ commentId, mutate = 'delete', mode = 'full_auto', cutoffMs = -1, content = '' }) {
    const response = await this.request('POST', '/api/test/ai-comment-race/worker-reply-stale', {
      body: { commentId, mutate, mode, cutoffMs, content, baseUrl: this.llm.baseUrl },
      timeoutMs: 60000,
    });
    assert.equal(response.status, 200, `worker stale reply failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** worker 单条审核（cron 与手动审核按钮共用的单条入口）。 */
  async workerModerate({ commentId, mode = 'assist' }) {
    const response = await this.request('POST', '/api/test/ai-comment-race/worker-moderate', {
      body: { commentId, mode, baseUrl: this.llm.baseUrl },
      timeoutMs: 60000,
    });
    assert.equal(response.status, 200, `worker moderate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 直接执行 cron 的回调体（worker.run()），用于与手动触发并发。 */
  async runCron() {
    const response = await this.request('POST', '/api/test/ai-comment-race/run-cron', {
      body: {},
      timeoutMs: 60000,
    });
    assert.equal(response.status, 200, `run-cron failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async healthOk() {
    const response = await this.request('GET', '/api/health', { timeoutMs: 3000 });
    return response.status === 200;
  }

  async readLogTail(maxLines = 200) {
    return readTail(this.logFile, maxLines);
  }

  /** 失败时打印 PB + mock 现场，便于 RED/GREEN 取证。 */
  async dumpEvidence(label) {
    const llmState = this.llm ? await this.llm.status().catch(() => null) : null;
    return {
      label,
      llm: llmState,
      logTail: await this.readLogTail(80),
    };
  }

  async stop() {
    await stopChild(this.child);
    this.child = null;
    if (this.llm) {
      await this.llm.close();
      this.llm = null;
    }
    if (!this.root) return;
    if (this.keep) {
      this.say(`kept temp dir: ${this.root}`);
      return;
    }
    await rm(this.root, { recursive: true, force: true });
  }
}
