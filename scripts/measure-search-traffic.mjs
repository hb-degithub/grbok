#!/usr/bin/env node
/**
 * 只读测量：`/api/search` 在隔离 PocketBase 0.22.48 上的耗时基线。
 *
 * 目的（对应 docs/superpowers/plans/2026-11-28-backend-reliability-and-performance.md 第 18 项）：
 *   用仓库自己的 `pb_hooks/search_api.pb.js` + `pb_migrations/` 起一个**临时** PB 实例，
 *   按固定的合成语料测「常见词 / 稀有词 / 未命中 / 中文两字子串 / 字面通配符」的
 *   完整 HTTP p50/p95、命中率、冷启动首请求，以及并发读下的 p95。可同时给出
 *   相同语句的 `EXPLAIN QUERY PLAN`，用于判断 B-tree / 表达式索引是否可能被命中。
 *
 * 安全边界（只读）：
 *   - 只读写 `mkdtemp('/tmp/measure-search-*')` 下的临时目录；
 *   - 不读写仓库 `pb_data`/`pb_local`，不连接生产或任何已运行的实例；
 *   - 只监听 `127.0.0.1` 随机端口；
 *   - 不修改任何仓库文件（`--out` 显式指定时才写结果 JSON）。
 *
 * 用法：
 *   node scripts/measure-search-traffic.mjs                       # 默认 5000 篇 × 2048 字
 *   node scripts/measure-search-traffic.mjs --posts 500           # 小语料对照
 *   node scripts/measure-search-traffic.mjs --posts 5000 --samples 40 --concurrency 4 \
 *     --out /tmp/search-baseline.json
 *
 * 依赖：PocketBase 0.22.48 与 sqlite3 可执行文件（默认 /tmp/o2-verify-tools/，
 * 或用 --pb-bin/--sqlite3-bin 指定）。脚本不会下载任何东西。
 *
 * 语料与查询的对应关系见 `buildCorpus()`；数字都是**本机实测**，不代表生产。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  posts: 5000,
  chars: 2048,
  drafts: 100,
  samples: 40,
  concurrency: 4,
  'concurrency-requests': 80,
  limit: 10,
  'pb-bin': process.env.B18_PB_BIN || process.env.O2_PB_BIN || '/tmp/o2-verify-tools/pb/pocketbase',
  'sqlite3-bin': process.env.B18_SQLITE3_BIN || process.env.O2_SQLITE3_BIN || '/tmp/o2-verify-tools/sqlite3',
};

// 语料里的固定词：与 `buildCorpus()` 一一对应，改词就必须同步改文档。
const TERMS = {
  commonBody: '缓存', // 每 4 篇正文命中 1 次（约 25%）
  rareBody: '獬豸', // 只有最旧的 3 篇正文命中
  miss: '龘靐', // 全语料不出现
  commonTitle: '基准', // 全部标题都含该词（标题级上限压力）
  rareTitle: '独特标题词', // 只有最旧 1 篇标题含该词
  asciiRare: 'zebra9f3a', // 只有 2 篇正文含该 ASCII 词
  excerpt: '摘要词', // 5 篇摘要含该词（摘要级）
};

const PAD_SENTENCES = [
  '这里是一段用于测量全表扫描开销的中性填充文本，不含任何被查询的词。',
  '它包含常见的标点与段落结构，用来逼近真实中文长文的字节分布。',
  '段落之间保留完整句子，避免因为截断产生不符合语料的边界条件。',
  '测量脚本只关心数据库扫描与请求处理的时间，不引入网络或渲染开销。',
  '所有数据都写入临时目录，进程退出后可以整体删除。',
];

function usage() {
  console.log(`用法: node scripts/measure-search-traffic.mjs [选项]

  --posts N                 已发布文章数（默认 ${DEFAULTS.posts}）
  --chars N                 每篇正文汉字数（默认 ${DEFAULTS.chars}）
  --drafts N                额外草稿数，用于状态过滤（默认 ${DEFAULTS.drafts}）
  --samples N               每个查询顺序采样次数（默认 ${DEFAULTS.samples}）
  --concurrency N           并发读 worker 数（默认 ${DEFAULTS.concurrency}）
  --concurrency-requests N  并发读总请求数（默认 ${DEFAULTS['concurrency-requests']}）
  --limit N                 搜索 limit（默认 ${DEFAULTS.limit}）
  --pb-bin PATH             PocketBase 0.22.48 可执行文件
  --sqlite3-bin PATH        sqlite3 可执行文件（用于灌数据/EXPLAIN）
  --out PATH                结果 JSON 输出路径（默认只打到 stdout）
  --extra-index title       额外建一个复合索引 (status, title) 后再测（对比方案 B；默认 none）
  --fts5-probe              额外在同一语料上测 FTS5 trigram 的召回/体积/耗时（对比方案 C）
  --keep                    保留临时目录（默认删除）
  --no-explain              跳过 EXPLAIN QUERY PLAN
  -h, --help
`);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, explain: true, keep: false, out: null, 'extra-index': 'none', 'fts5-probe': false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) throw new Error(`无法识别的参数: ${raw}`);
    const key = raw.slice(2);
    if (key === 'help') { usage(); process.exit(0); }
    if (key === 'keep') { opts.keep = true; continue; }
    if (key === 'fts5-probe') { opts['fts5-probe'] = true; continue; }
    if (key === 'no-explain') { opts.explain = false; continue; }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`参数 ${raw} 缺少取值`);
    i += 1;
    if (key === 'out') { opts.out = value; continue; }
    if (key === 'extra-index') {
      if (!['none', 'title'].includes(value)) throw new Error('--extra-index 只支持 none|title');
      opts['extra-index'] = value;
      continue;
    }
    if (!(key in opts)) throw new Error(`未知参数: ${raw}`);
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`参数 ${raw} 需要非负数字`);
    opts[key] = n;
  }
  for (const key of ['posts', 'chars', 'samples', 'limit']) {
    if (!Number.isInteger(opts[key]) || opts[key] < 1) throw new Error(`--${key} 必须是正整数`);
  }
  return opts;
}

function assertExecutable(bin, label) {
  try {
    fs.accessSync(bin, fs.constants.X_OK);
  } catch {
    throw new Error(`${label} 不可执行: ${bin}（用 --${label === 'PocketBase' ? 'pb-bin' : 'sqlite3-bin'} 指定）`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: options.stdio || ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function startPocketBase(work, pbBin) {
  const port = await freePort();
  const logPath = path.join(work, 'pb-instance.log');
  const logFd = fs.openSync(logPath, 'w');
  const child = spawn(pbBin, ['serve', `--http=127.0.0.1:${port}`, `--dir=${path.join(work, 'pb_data')}`, '--dev=false'], {
    cwd: work,
    stdio: ['ignore', logFd, logFd],
  });
  const started = Date.now();
  const deadline = started + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`PocketBase 提前退出（code=${child.exitCode}）:\n${await fsp.readFile(logPath, 'utf8').catch(() => '')}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
      const body = await res.json().catch(() => ({}));
      if (res.ok && Number(body.code) === 200) {
        fs.closeSync(logFd);
        return { child, port, logPath };
      }
    } catch {
      // 启动中，继续轮询
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGKILL');
  fs.closeSync(logFd);
  throw new Error('PocketBase 启动超时（120s）');
}

async function stopPocketBase(instance) {
  if (!instance?.child || instance.child.exitCode !== null) return;
  const { child } = instance;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(timer);
}

/**
 * 两阶段 bootstrap：PB 0.22.48 在空库上会先跑用户迁移导致失败（仓库既有结论，
 * 见 tests/recovery/o2_pb_api.py 注释）。先空迁移目录建核心表，再挂仓库迁移。
 */
async function bootstrap(work, pbBin) {
  const hooksDir = path.join(work, 'pb_hooks');
  const migrationsDir = path.join(work, 'pb_migrations');
  await fsp.mkdir(hooksDir, { recursive: true });
  await fsp.mkdir(migrationsDir, { recursive: true });
  await fsp.copyFile(path.join(REPO_ROOT, 'pb_hooks/search_api.pb.js'), path.join(hooksDir, 'search_api.pb.js'));

  let instance = await startPocketBase(work, pbBin);
  await stopPocketBase(instance);

  const migrations = (await fsp.readdir(path.join(REPO_ROOT, 'pb_migrations')))
    .filter((f) => f.endsWith('.js'))
    .sort();
  for (const file of migrations) {
    await fsp.copyFile(path.join(REPO_ROOT, 'pb_migrations', file), path.join(migrationsDir, file));
  }
  instance = await startPocketBase(work, pbBin);
  await stopPocketBase(instance);
  return { hooksDir, migrationsDir, migrations: migrations.length };
}

function padContent(chars, marker) {
  // 先拼纯文本再截断：保证每篇正文恰好 `chars` 个汉字（HTML 只保留外层 <p>）。
  let plain = '';
  let i = 0;
  while (plain.length < chars + 32) {
    plain += PAD_SENTENCES[i % PAD_SENTENCES.length];
    i += 1;
  }
  const clipped = [...plain].slice(0, chars).join('');
  // marker 放在正文靠后的位置：命中越晚，全表扫描越接近最坏情况。
  if (!marker) return `<p>${clipped}</p>`;
  const cut = Math.max(1, Math.floor([...clipped].length * 0.9));
  const head = [...clipped].slice(0, cut).join('');
  const tail = [...clipped].slice(cut).join('');
  return `<p>${head}${marker}${tail}</p>`;
}

function quote(value) {
  if (value.includes("'")) throw new Error(`语料里不允许出现单引号: ${value.slice(0, 40)}`);
  return `'${value}'`;
}

function publishedAt(index) {
  // index 越大越旧：稀有词放在最旧的尾部，强制稀有查询扫完整个语料。
  const base = Date.UTC(2026, 10, 28, 0, 0, 0);
  const d = new Date(base - index * 86_400_000);
  return `${d.toISOString().slice(0, 10)} 00:00:00.000Z`;
}

/**
 * 写入语料（直接写 sqlite，避免 5000 次 HTTP 创建请求把测量时间耗在写入上）。
 * 字段取自 pb_migrations 应用后的真实表结构。
 */
async function seed(work, opts, sqliteBin) {
  const dbPath = path.join(work, 'pb_data', 'data.db');
  const authorId = 'b18author0000001';
  const sqlPath = path.join(work, 'seed.sql');
  const stream = fs.createWriteStream(sqlPath);
  const write = async (chunk) => {
    if (!stream.write(chunk)) await new Promise((r) => stream.once('drain', r));
  };

  await write('BEGIN;\n');
  await write(
    `INSERT INTO users (id, email, passwordHash, tokenKey, username, verified, name, role)`
    + ` VALUES ('${authorId}', 'b18-author@b18.invalid', 'x', 'x', 'b18author', 1, 'B18 基准作者', 'author');\n`,
  );

  const published = opts.posts;
  const draftBase = published;
  let contentBytes = 0;

  for (let i = 1; i <= published + opts.drafts; i += 1) {
    const isDraft = i > draftBase;
    const isRareBody = !isDraft && i > published - 3; // 最旧 3 篇
    const isAsciiRare = !isDraft && (i === published - 10 || i === published - 20);
    const isCommonBody = !isDraft && i % 4 === 0;
    const isExcerpt = !isDraft && (i === 50 || i === 60 || i === 70 || i === 80 || i === 90);
    const isRareTitle = !isDraft && i === published;

    let marker = '';
    if (isRareBody) marker = `本文记录${TERMS.rareBody}的观测与处置。`;
    else if (isAsciiRare) marker = `正文里出现 ${TERMS.asciiRare} 这个标识。`;
    else if (isCommonBody) marker = `本节讨论${TERMS.commonBody}与数据库之间的取舍。`;
    if (isDraft) marker = `草稿也提到${TERMS.commonBody}，但不应被检索到。`;

    const content = padContent(opts.chars, marker);
    contentBytes += Buffer.byteLength(content, 'utf8');
    const title = isRareTitle
      ? `${TERMS.commonTitle}文章 ${String(i).padStart(5, '0')} ${TERMS.rareTitle}`
      : `${TERMS.commonTitle}文章 ${String(i).padStart(5, '0')} 编号${i}`;
    const excerpt = isExcerpt
      ? `摘要里提到${TERMS.excerpt}的样例文章 ${i}`
      : `中性摘要 ${i}，只用于占位`;
    const status = isDraft ? 'draft' : 'published';
    const id = `r${(0x1000000000 + i).toString(16)}`;

    await write(
      `INSERT INTO posts (id, title, slug, content, excerpt, status, published_at, author)`
      + ` VALUES ('${id}', ${quote(title)}, 'b18-post-${i}', ${quote(content)}, ${quote(excerpt)},`
      + ` '${status}', '${publishedAt(i)}', '${authorId}');\n`,
    );
  }

  // 标签：命中标签槽位分支；不影响文章扫描测量。
  await write(
    `INSERT INTO tags (id, name, slug, description) VALUES ('b18tag000000001', '${TERMS.commonBody}', 'b18-cache', '基准标签');\n`,
  );
  await write('COMMIT;\n');

  await new Promise((resolve, reject) => {
    stream.end((err) => (err ? reject(err) : resolve()));
  });

  const seedResult = await new Promise((resolve, reject) => {
    const child = spawn(sqliteBin, ['-bail', dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`seed 失败: ${stderr}`))));
    fs.createReadStream(sqlPath).pipe(child.stdin);
  });
  await seedResult;
  await fsp.rm(sqlPath, { force: true });

  return {
    author_id: authorId,
    published_posts: published,
    draft_posts: opts.drafts,
    chars_per_post: opts.chars,
    content_bytes: contentBytes,
  };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const idx = Math.min(ordered.length - 1, Math.max(0, Math.ceil((p / 100) * ordered.length) - 1));
  return ordered[idx];
}

function stats(samples) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    samples: samples.length,
    min_ms: round(Math.min(...samples)),
    p50_ms: round(percentile(samples, 50)),
    p95_ms: round(percentile(samples, 95)),
    max_ms: round(Math.max(...samples)),
    mean_ms: round(mean),
  };
}

function round(n) {
  return Math.round(n * 100) / 100;
}

async function request(port, query, limit) {
  const url = `http://127.0.0.1:${port}/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
  const t0 = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  const elapsed = performance.now() - t0;
  let body = null;
  try { body = JSON.parse(text); } catch { /* 保留原始文本 */ }
  return { elapsed, status: res.status, body, text };
}

async function measureQuery(port, { id, query, limit, samples, expect }) {
  const latencies = [];
  let last = null;
  let errors = 0;
  for (let i = 0; i < samples; i += 1) {
    const r = await request(port, query, limit);
    if (r.status !== 200 || !r.body) { errors += 1; continue; }
    latencies.push(r.elapsed);
    last = r.body;
  }
  return {
    id,
    query,
    limit,
    expect,
    http_errors: errors,
    total: last?.total ?? null,
    results: Array.isArray(last?.results) ? last.results.length : null,
    hit_rate: Array.isArray(last?.results) ? round(last.results.length / limit) : null,
    ...stats(latencies),
  };
}

async function measureConcurrent(port, { query, limit, workers, requests }) {
  const latencies = [];
  let errors = 0;
  let issued = 0;
  const t0 = performance.now();
  const worker = async () => {
    while (issued < requests) {
      issued += 1;
      const r = await request(port, query, limit);
      if (r.status !== 200 || !r.body) errors += 1;
      else latencies.push(r.elapsed);
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  const wall = performance.now() - t0;
  return {
    query,
    workers,
    requests,
    errors,
    wall_ms: round(wall),
    qps: round((requests / wall) * 1000),
    ...stats(latencies),
  };
}

async function explainPlans(sqliteBin, dbPath, term) {
  const pattern = `%${term}%`;
  const statements = {
    exact_title: `SELECT * FROM posts WHERE status='published' AND title = '${term}' ORDER BY published_at DESC, id DESC LIMIT 10`,
    title_like: `SELECT * FROM posts WHERE status='published' AND title LIKE '${pattern}' ESCAPE '\\' ORDER BY published_at DESC, id DESC LIMIT 10`,
    excerpt_like: `SELECT * FROM posts WHERE status='published' AND excerpt LIKE '${pattern}' ESCAPE '\\' ORDER BY published_at DESC, id DESC LIMIT 10`,
    content_like: `SELECT * FROM posts WHERE status='published' AND content LIKE '${pattern}' ESCAPE '\\' ORDER BY published_at DESC, id DESC LIMIT 10`,
    count_sql: `SELECT (SELECT COUNT(*) FROM posts p WHERE p.status='published' AND (p.title LIKE '${pattern}' ESCAPE '\\' OR p.excerpt LIKE '${pattern}' ESCAPE '\\' OR p.content LIKE '${pattern}' ESCAPE '\\')) AS posts, (SELECT COUNT(*) FROM tags t WHERE t.name LIKE '${pattern}' ESCAPE '\\' OR t.description LIKE '${pattern}' ESCAPE '\\') AS tags`,
  };
  const plans = {};
  for (const [key, sql] of Object.entries(statements)) {
    const res = await run(sqliteBin, ['-readonly', dbPath, `EXPLAIN QUERY PLAN ${sql}`]);
    plans[key] = res.code === 0
      ? res.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
      : [`ERROR: ${res.stderr.trim()}`];
  }
  return plans;
}

async function tableStats(sqliteBin, dbPath) {
  const res = await run(sqliteBin, ['-readonly', dbPath,
    "SELECT (SELECT COUNT(*) FROM posts WHERE status='published'), (SELECT COUNT(*) FROM posts),"
    + ' (SELECT COALESCE(SUM(LENGTH(content)),0) FROM posts);']);
  const line = res.stdout.trim().split('|');
  const dbBytes = (await fsp.stat(dbPath)).size;
  const allPosts = Number(line[1] || 0);
  const contentChars = Number(line[2] || 0);
  return {
    published_posts: Number(line[0] || 0),
    all_posts: allPosts,
    content_chars: contentChars,
    avg_chars_per_post: allPosts ? Math.round(contentChars / allPosts) : 0,
    data_db_bytes: dbBytes,
  };
}

async function runSqlWithStdin(sqliteBin, args, sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(sqliteBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0
      ? resolve(stdout)
      : reject(new Error(`sqlite3 失败(code=${code}): ${stderr.trim() || stdout.trim()}`))));
    child.stdin.end(sql);
  });
}

/** 用 sqlite3 CLI 的 `.timer on` 计时；每条语句重复 repeats 次，取中位数。 */
async function timedStatements(sqliteBin, dbPath, statements, repeats = 5) {
  const out = {};
  for (const statement of statements) {
    const args = ['-readonly', '-cmd', '.timer on', dbPath, ...Array(repeats).fill(statement)];
    const stdout = await runSqlWithStdin(sqliteBin, args, '');
    const times = [...stdout.matchAll(/^Run Time: real ([0-9.]+)/gm)].map((m) => Number(m[1]) * 1000);
    const firstLine = stdout.split('\n').map((l) => l.trim()).find((l) => /^-?\d+$/.test(l));
    out[statement] = {
      rows: firstLine !== undefined ? Number(firstLine) : null,
      p50_ms: times.length ? round(percentile(times, 50)) : null,
      min_ms: times.length ? round(Math.min(...times)) : null,
      repeats: times.length,
    };
  }
  return out;
}

/**
 * 方案 C 探针：在同一语料上建 FTS5 trigram 外部内容表，记录
 *   1) 索引体积与构建耗时（写入放大/回填成本）；
 *   2) 2 字中文查询的召回（trigram 要求 ≥3 字）；
 *   3) 3 字查询的耗时，与同语料的 LIKE 全表扫描对比。
 * 只在临时库里操作，测量结束随临时目录删除。
 */
async function fts5Probe(sqliteBin, dbPath, opts) {
  const sizeBefore = (await fsp.stat(dbPath)).size;
  const ddl = "CREATE VIRTUAL TABLE IF NOT EXISTS b18_fts_tri USING fts5(content, tokenize='trigram')";
  const t0 = performance.now();
  await runSqlWithStdin(sqliteBin, ['-bail', dbPath], `${ddl};\n`);
  const ddlMs = performance.now() - t0;
  const t1 = performance.now();
  await runSqlWithStdin(sqliteBin, ['-bail', dbPath],
    `INSERT INTO b18_fts_tri(content) SELECT content FROM posts WHERE status='published';\n`);
  const buildMs = performance.now() - t1;
  const sizeAfter = (await fsp.stat(dbPath)).size;

  const timed = await timedStatements(sqliteBin, dbPath, [
    `SELECT COUNT(*) FROM b18_fts_tri WHERE b18_fts_tri MATCH '${TERMS.commonBody}'`,
    `SELECT COUNT(*) FROM b18_fts_tri WHERE b18_fts_tri MATCH '中性填'`,
    `SELECT COUNT(*) FROM posts WHERE status='published' AND content LIKE '%${TERMS.commonBody}%'`,
    `SELECT COUNT(*) FROM posts WHERE status='published' AND content LIKE '%中性填%'`,
  ], 5);

  return {
    note: 'FTS5 trigram 建在同一个临时库上；体积/构建耗时含 shadow 表，属本机实测。'
      + '2 字 MATCH 返回 0 是 trigram 的固有限制（<3 字无法索引）。',
    sqlite_has_fts5: true,
    ddl,
    ddl_ms: round(ddlMs),
    build_ms: round(buildMs),
    indexed_rows: opts.posts,
    db_bytes_before: sizeBefore,
    db_bytes_after: sizeAfter,
    index_bytes: sizeAfter - sizeBefore,
    index_ratio: round((sizeAfter - sizeBefore) / sizeBefore),
    queries: timed,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  assertExecutable(opts['pb-bin'], 'PocketBase');
  assertExecutable(opts['sqlite3-bin'], 'sqlite3');

  const version = (await run(opts['pb-bin'], ['--version'])).stdout.trim();
  if (!version.includes('0.22.48')) {
    console.warn(`[warn] 当前 PocketBase 版本 ${version || 'unknown'} 不是基线版本 0.22.48`);
  }

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'measure-search-'));
  const result = {
    generated_at: new Date().toISOString(),
    host: `${os.platform()} ${os.arch()} ${os.release()} / node ${process.version}`,
    cpu: `${os.cpus()[0]?.model || 'unknown'} × ${os.cpus().length}`,
    total_mem_bytes: os.totalmem(),
    pb_version: version,
    pb_bin: opts['pb-bin'],
    sqlite3_bin: opts['sqlite3-bin'],
    settings: {
      posts: opts.posts,
      chars: opts.chars,
      drafts: opts.drafts,
      samples: opts.samples,
      concurrency: opts.concurrency,
      concurrency_requests: opts['concurrency-requests'],
      limit: opts.limit,
      work_dir: work,
    },
    terms: TERMS,
    caveat: '合成语料 + 单机隔离实例实测；不等同于生产数据分布，也不能外推为生产 p95。',
  };

  let instance = null;
  try {
    const boot = await bootstrap(work, opts['pb-bin']);
    result.migrations_applied = boot.migrations;
    const dbPath = path.join(work, 'pb_data', 'data.db');
    result.fixture = await seed(work, opts, opts['sqlite3-bin']);

    // 方案 B（部分）探针：复合索引 (status, title) 只能加速等值/前缀，且不由 PB
    // _collections 管理（临时库专用）。用于回答“加一个便宜索引能救多少”。
    if (opts['extra-index'] === 'title') {
      const ddl = 'CREATE INDEX IF NOT EXISTS b18_idx_posts_status_title ON posts (status, title)';
      const sizeBefore = (await fsp.stat(dbPath)).size;
      const t0 = performance.now();
      await runSqlWithStdin(opts['sqlite3-bin'], ['-bail', dbPath], `${ddl};\n`);
      result.extra_index = {
        ddl,
        build_ms: round(performance.now() - t0),
        db_bytes_before: sizeBefore,
        db_bytes_after: (await fsp.stat(dbPath)).size,
        note: '临时库专用：未写入 pb_migrations；测量结束随临时目录删除。',
      };
    }

    instance = await startPocketBase(work, opts['pb-bin']);
    const { port } = instance;

    // 冷启动首请求：包含 goja hook 首次编译。
    const cold = await request(port, TERMS.commonBody, opts.limit);
    result.cold = {
      query: TERMS.commonBody,
      limit: opts.limit,
      status: cold.status,
      elapsed_ms: round(cold.elapsed),
      note: 'PB 刚启动后的第一个搜索请求，含 hook 首次编译；只采 1 次，不参与 p95。',
    };

    // 预热（不采样）。
    for (const query of [TERMS.commonBody, TERMS.rareBody, TERMS.miss, TERMS.commonTitle]) {
      await request(port, query, opts.limit);
    }

    const queries = [
      { id: 'common_body_2char', query: TERMS.commonBody, expect: '约 25% 正文命中（中文两字子串）' },
      { id: 'rare_body', query: TERMS.rareBody, expect: '只有最旧 3 篇正文命中（最坏扫描）' },
      { id: 'miss', query: TERMS.miss, expect: '0 命中' },
      { id: 'common_title', query: TERMS.commonTitle, expect: '全部标题命中（标题级上限压力）' },
      { id: 'rare_title', query: TERMS.rareTitle, expect: '只有最旧 1 篇标题命中' },
      { id: 'ascii_rare', query: TERMS.asciiRare, expect: '2 篇正文命中' },
      { id: 'literal_percent', query: '%%', expect: '字面量 %%，0 命中（不退化通配）' },
      { id: 'excerpt', query: TERMS.excerpt, expect: '5 篇摘要命中（摘要级）' },
    ];

    result.warm = {};
    for (const q of queries) {
      result.warm[q.id] = await measureQuery(port, {
        ...q,
        limit: opts.limit,
        samples: opts.samples,
      });
      const row = result.warm[q.id];
      console.log(`[warm] ${q.id.padEnd(20)} q=${q.query.padEnd(10)} p50=${row.p50_ms}ms p95=${row.p95_ms}ms `
        + `total=${row.total} results=${row.results} errors=${row.http_errors}`);
    }

    result.concurrent = await measureConcurrent(port, {
      query: TERMS.rareBody,
      limit: opts.limit,
      workers: opts.concurrency,
      requests: opts['concurrency-requests'],
    });
    console.log(`[conc] workers=${opts.concurrency} requests=${opts['concurrency-requests']} `
      + `p50=${result.concurrent.p50_ms}ms p95=${result.concurrent.p95_ms}ms qps=${result.concurrent.qps} errors=${result.concurrent.errors}`);

    await stopPocketBase(instance);
    instance = null;

    result.storage = await tableStats(opts['sqlite3-bin'], dbPath);
    if (opts.explain) {
      result.explain = await explainPlans(opts['sqlite3-bin'], dbPath, TERMS.commonBody);
    }
    if (opts['fts5-probe']) {
      result.fts5 = await fts5Probe(opts['sqlite3-bin'], dbPath, opts);
      console.log(`[fts5] index_bytes=${result.fts5.index_bytes} build_ms=${result.fts5.build_ms} `
        + `2char_match=${result.fts5.queries[`SELECT COUNT(*) FROM b18_fts_tri WHERE b18_fts_tri MATCH '${TERMS.commonBody}'`]?.rows} `
        + `3char_match=${result.fts5.queries[`SELECT COUNT(*) FROM b18_fts_tri WHERE b18_fts_tri MATCH '中性填'`]?.rows}`);
    }
  } finally {
    if (instance) await stopPocketBase(instance);
    if (!opts.keep) await fsp.rm(work, { recursive: true, force: true });
  }

  const text = JSON.stringify(result, null, 2);
  if (opts.out) {
    await fsp.writeFile(opts.out, `${text}\n`, 'utf8');
    console.log(`\n[out] ${opts.out}`);
  } else {
    console.log(`\n${text}`);
  }
}

main().catch((err) => {
  console.error(`[fatal] ${err?.stack || err}`);
  process.exit(1);
});
