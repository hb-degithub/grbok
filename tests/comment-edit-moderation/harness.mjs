// A4 隔离 PocketBase 测试装置（真实 PB 0.22.48，临时目录 + 回环随机端口）。
//
// 被测行为：评论正文修改后的重新清洗、审核状态重置与 AI 字段失效、
// 垃圾/已删除评论不得因编辑复活、正文与状态在同一事务内落库、
// 已有 AI 回复时不得因编辑产生第二条回复。
//
// 设计约束（与 tests/comment-replies、tests/scheduled-publish 的装置一致）：
//   * 不写仓库文件；实例数据、hooks 副本、日志全部落在 os.tmpdir() 的临时目录。
//   * 不连接生产：只监听 127.0.0.1 的随机端口，邮件/网关/AI 能力全部关闭。
//   * 全新数据目录先以空 hooks/迁移目录引导一次，否则 001 迁移会报
//     "no such table: _collections"（既有驱动已实证）。
//   * 被测 hooks / 迁移从仓库复制进临时实例，确保跑的是当前工作区代码；
//     tests/comment-edit-moderation/fixtures/ 追加进同一个 pb_hooks 副本。
//   * 评论限流桶在每个编辑用例前清零（commercial 策略不改），保证用例之间互不影响。
//
// 由 scripts/test-comment-edit-moderation.mjs 通过 PB_BINARY 环境变量指定二进制；
// 直接 `node --test tests/comment-edit-moderation/` 时按内置候选路径解析。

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
export const NATIVE_ADMIN = { email: 'a4-native-admin@example.local', password: 'NativeTest12345!' };
// 非信任作者（Lv1）：开启审核时必须重新进入 pending。
export const READER = { email: 'a4-reader@example.local', name: 'A4 Reader', level: 1 };
// 既有可信策略：Lv3+ 评论免审核（validate_comment.pb.js 的既有规则）。
export const TRUSTED = { email: 'a4-trusted@example.local', name: 'A4 Trusted', level: 3 };
export const VERIFICATION_CODE = '654321';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES = [
  {
    source: path.join(HERE, 'fixtures', 'comment_edit_moderation_fixture.pb.js'),
    target: 'zz_comment_edit_moderation_fixture.pb.js',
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

/**
 * 从 PB 错误响应里提取业务错误码。
 * 编辑端点用 ApiError(status, message, { code: ValidationError(code, message) })，
 * 响应形如 { code:400, message, data:{ code:{ code, message } } }；为兼容旧式
 * BadRequestError（data 为空），同时接受 data.code 为字符串的情形。
 */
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
    // 明确关闭全部外部投递/网关/AI 路径。
    MAIL_GATEWAY_ENABLED: 'false',
    MAIL_ACCOUNT_ENABLED: 'false',
    MAIL_OTP_ENABLED: 'false',
    MAIL_ARCHIVE_API_ENABLED: 'false',
    AI_BASE_URL: '',
    AI_API_KEY: '',
    AI_MODEL: '',
    AI_ALLOWED_ORIGINS: '',
    PUBLIC_SITE_URL: `http://127.0.0.1:${port}`,
    PUBLIC_POCKETBASE_URL: `http://127.0.0.1:${port}`,
    BLOG_AUTH_LOOPBACK_BASE: `http://127.0.0.1:${port}`,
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

export class CommentEditHarness {
  constructor({ pbBinary, keep = false, logger = log } = {}) {
    this.explicitPb = pbBinary;
    this.keep = keep || process.env.COMMENT_EDIT_MODERATION_KEEP === '1';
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

    this.root = await mkdtemp(path.join(os.tmpdir(), 'comment-edit-moderation-'));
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
    const seeded = await this.request('POST', '/api/test/comment-edit-moderation/seed-user', {
      body: {
        email: user.email,
        password: ACCOUNT_PASSWORD,
        name: user.name,
        level: user.level,
      },
    });
    assert.equal(seeded.status, 200, `seed user failed: ${seeded.status} ${seeded.text}`);
    assert.equal(seeded.json.level, user.level, `seeded level mismatch: ${seeded.text}`);
    assert.equal(seeded.json.verified, true, 'seeded user must be email-verified');
    const auth = await this.request('POST', '/api/collections/users/auth-with-password', {
      body: { identity: user.email, password: ACCOUNT_PASSWORD },
    });
    assert.equal(auth.status, 200, `user login failed: ${auth.status} ${auth.text}`);
    assert.ok(auth.json && auth.json.token, 'user login must return a token');
    this.say(`user: ${seeded.json.id} <${user.email}> level ${user.level}`);
    return {
      id: String(seeded.json.id),
      token: String(auth.json.token),
      email: user.email,
      name: user.name,
      level: user.level,
    };
  }

  uniqueSlug(prefix = 'a4') {
    let slug = '';
    do {
      slug = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
    } while (this.slugs.has(slug));
    this.slugs.add(slug);
    return slug;
  }

  /** 原生 admin 直接建已发布文章（绕过 posts 集合规则，用于构造评论目标）。 */
  async createPost(overrides = {}) {
    const body = {
      title: 'A4 fixture post',
      slug: this.uniqueSlug(),
      content: '<p>fixture</p>',
      status: 'published',
      author: this.users.reader.id,
      ...overrides,
    };
    const response = await this.request('POST', '/api/collections/posts/records', {
      body,
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `post create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 清空限流桶（用例隔离；不修改策略/阈值）。 */
  async resetRate() {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/reset-rate', { body: {} });
    assert.equal(response.status, 200, `reset-rate failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 写入站点设置（json 字段按前端同款字符串形态保存）。 */
  async setSetting(key, value) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/setting', {
      body: { key, value: String(value) },
    });
    assert.equal(response.status, 200, `set setting failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 写入 ai_settings（comment_mode / banned_words），不启用 AI 端点。 */
  async setAi({ commentMode = 'off', bannedWordsEnabled = false, bannedWords = [] } = {}) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/ai', {
      body: { commentMode, bannedWordsEnabled, bannedWords },
    });
    assert.equal(response.status, 200, `set ai settings failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 直接写入一次性邮箱验证码（绕过发信；编辑入口只校验 verificationCodes）。 */
  async issueCode(email, code = VERIFICATION_CODE) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/code', {
      body: { email, code },
    });
    assert.equal(response.status, 200, `issue code failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 以真实登录用户提交评论（创建路径；审核状态由服务端决定）。 */
  async submitComment({ postId, content, user = this.users.reader, parentId = null } = {}) {
    const body = {
      post_id: postId,
      author_name: user.name,
      author_email: user.email,
      content,
    };
    if (parentId) body.parent_id = parentId;
    return this.request('POST', '/api/collections/comments/records', {
      body,
      token: user.token,
      timeoutMs: 15000,
    });
  }

  /** 夹具 DAO 直接写入评论（绕过请求钩子；status/deleted/ai 字段均可指定）。 */
  async createDaoComment({
    postId,
    parentId = '',
    status = 'approved',
    deleted = false,
    content = 'A4 dao comment',
    authorName = 'A4 DAO',
    authorEmail = '',
    authorUserId = '',
    isAi = false,
    aiModerated = false,
    aiVerdict = '',
    aiReason = '',
    aiReplied = false,
  }) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/comment', {
      body: {
        postId,
        parentId,
        status,
        deleted,
        content,
        authorName,
        authorEmail,
        authorUserId,
        isAi,
        aiModerated,
        aiVerdict,
        aiReason,
        aiReplied,
      },
    });
    assert.equal(response.status, 200, `dao comment failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 走受保护编辑端点（每次先清空 IP 限流桶；策略阈值不改）。 */
  async editComment({ id, content, email, code = VERIFICATION_CODE }) {
    await this.resetRate();
    return this.request('POST', `/api/comments/${encodeURIComponent(id)}/edit`, {
      body: { content, author_email: email, verification_code: code },
      timeoutMs: 15000,
    });
  }

  /** 夹具读取原始评论（含 status/deleted/ai 字段），用于“落库证据”。 */
  async rawComment(id) {
    const response = await this.request('GET', `/api/test/comment-edit-moderation/comment?id=${encodeURIComponent(id)}`);
    assert.equal(response.status, 200, `raw comment failed: ${response.status} ${response.text}`);
    return response.json.comment;
  }

  /** 公开视图 public_comments（匿名可读），用于“是否公开”证据。 */
  async publicComments(postId) {
    const filter = encodeURIComponent(`post_id = "${postId}"`);
    const response = await this.request('GET', `/api/collections/public_comments/records?perPage=200&filter=${filter}`);
    assert.equal(response.status, 200, `public_comments read failed: ${response.status} ${response.text}`);
    return response.json.items || [];
  }

  /** 管理端读取评论（staff 规则之外的原生 admin）。 */
  async listComments(filter = '') {
    const query = filter ? `&filter=${encodeURIComponent(filter)}` : '';
    const response = await this.request('GET', `/api/collections/comments/records?perPage=200${query}`, {
      token: this.nativeToken,
    });
    assert.equal(response.status, 200, `comment list failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 安装 SQLite 触发器：该评论某次 UPDATE 命中条件时强制失败（注入事务失败）。 */
  async installFailTrigger(id) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/trigger', { body: { id } });
    assert.equal(response.status, 200, `install trigger failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async dropFailTrigger() {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/drop-trigger', { body: {} });
    assert.equal(response.status, 200, `drop trigger failed: ${response.status} ${response.text}`);
    return response.json;
  }

  /** 走 ai_comment_worker.processOneReply（cutoff=-1 = 管理员手动触发的语义）。 */
  async workerReply(id) {
    const response = await this.request('POST', '/api/test/comment-edit-moderation/worker-reply', {
      body: { id },
      timeoutMs: 30000,
    });
    assert.equal(response.status, 200, `worker reply failed: ${response.status} ${response.text}`);
    return response.json;
  }

  async healthOk() {
    const response = await this.request('GET', '/api/health', { timeoutMs: 3000 });
    return response.status === 200;
  }

  async readLogTail(maxLines = 200) {
    return readTail(this.logFile, maxLines);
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
