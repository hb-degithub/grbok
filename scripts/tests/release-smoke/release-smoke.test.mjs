// O3 回归测试：部署后冒烟契约与跨版本发布清单
//
// 覆盖计划 O3（docs/superpowers/plans/2026-11-28-reader-experience-and-release.md
// 第 258-272 行）要求的行为：
//   1. 部署后冒烟除首页 200 外，必须校验 1 条真实已发布文章详情页
//      （HTTP 200 且含标题元素 post-title）与 1 个核心公开 API
//      （/api/search 的 results[]/total/query 结构）。
//   2. 任一检查项失败立即非零，并保留可排查的证据（状态码/响应头/响应体/请求行）。
//   3. 冒烟只发 GET、只打本机回环（SSR :4321 / Caddy :18080），不写任何生产数据。
//   4. scripts/deploy-ssr.sh 的 --smoke-only 是冒烟的唯一实现；CI 的 deploy 末尾
//      用独立步骤调用它，远端脚本保持 POSIX sh 兼容，既有版本/哈希契约不变。
//   5. docs/RELEASE_CHECKLIST.md 覆盖前端依赖面（迁移/hooks/环境变量/接口字段）、
//      Expand-and-Contract 顺序与「只回退前端」的回滚步骤。
//
// 这些用例不是字符串存在性断言：scripts/deploy-ssr.sh 会被真实执行
// （仅把 DEPLOY_ROOT / 证据目录 / 临时目录重定向到临时目录），curl 由
// scripts/tests/release-smoke/curl-stub.mjs 精确模拟（状态码/响应体/无响应三种形态），
// 断言的是退出码、证据文件与 curl 调用参数。不发起真实网络请求、不触达生产。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '../../..');
const DEPLOY_SCRIPT = path.join(ROOT, 'scripts', 'deploy-ssr.sh');
const WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'test.yml');
const CHECKLIST_PATH = path.join(ROOT, 'docs', 'RELEASE_CHECKLIST.md');
const FIXTURES = path.join(HERE, 'fixtures');
const CURL_STUB = path.join(HERE, 'curl-stub.mjs');

const DEPLOY_STEP_NAME = 'Verify checksum and deploy on server';
const SMOKE_STEP_NAME = 'Post-deploy smoke: article page and public API';

const SSR_BASE = 'http://127.0.0.1:4321';
const API_BASE = 'http://127.0.0.1:18080';
const ARTICLE_SLUG = 'reader-reliability';
const ARTICLE_URL = `${SSR_BASE}/posts/${ARTICLE_SLUG}`;
const SEARCH_URL = `${API_BASE}/api/search?q=`;

// 生产机登录 shell 可能是 dash：CI 远端脚本必须在 POSIX shell 下可执行。
const POSIX_SHELL = execFileSync('bash', ['-c', 'command -v dash || command -v sh'], {
  encoding: 'utf8',
}).trim();

function fixture(name) {
  return path.join(FIXTURES, name);
}

// ─────────────────────────────────────────────────────────────────────────────
// 极简 YAML 提取器：只为从 test.yml 取出 deploy job 的 steps（含 with.script）。
// 不引入新依赖，也不做通用 YAML 解析；与 O1 回归测试同一套最小实现。
// ─────────────────────────────────────────────────────────────────────────────

function extractJob(text, jobId) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^ {2}${jobId}:\\s*$`).test(line));
  assert.notEqual(start, -1, `workflow 中找不到 job: ${jobId}`);
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      block.push(line);
      continue;
    }
    if (line.length - line.trimStart().length <= 2) break;
    block.push(line);
  }
  return block;
}

function yamlScalar(raw) {
  const value = raw.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function readBlockScalar(lines, startIdx, parentIndent) {
  const collected = [];
  let i = startIdx;
  let contentIndent = null;
  for (; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      collected.push('');
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= parentIndent) break;
    if (contentIndent === null) contentIndent = indent;
    collected.push(line.slice(Math.min(contentIndent, indent)));
  }
  while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();
  return [collected.join('\n') + '\n', i];
}

function parseIndentedMap(lines, startIdx, indent) {
  const map = {};
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const currentIndent = line.length - line.trimStart().length;
    if (currentIndent < indent) break;
    if (currentIndent > indent) {
      i += 1;
      continue;
    }
    const match = line.slice(indent).match(/^([^\s:][^:]*):(?:\s+(.*))?$/);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1].trim();
    const rest = (match[2] ?? '').trim();
    if (rest.startsWith('|') || rest.startsWith('>')) {
      const [text, next] = readBlockScalar(lines, i + 1, indent);
      map[key] = text;
      i = next;
      continue;
    }
    if (rest === '') {
      const [child, next] = parseIndentedMap(lines, i + 1, indent + 2);
      map[key] = child;
      i = next;
      continue;
    }
    map[key] = yamlScalar(rest);
    i += 1;
  }
  return [map, i];
}

function extractSteps(jobBlock) {
  const steps = [];
  let current = null;
  for (const line of jobBlock) {
    if (/^ {6}- /.test(line)) {
      if (current) steps.push(current);
      current = ['        ' + line.trim().slice(2)];
      continue;
    }
    if (current) current.push(line);
  }
  if (current) steps.push(current);
  return steps.map((lines) => parseIndentedMap(lines, 0, 8)[0]);
}

function deploySteps() {
  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  return extractSteps(extractJob(workflow, 'deploy'));
}

function findStep(steps, name) {
  const step = steps.find((candidate) => candidate.name === name);
  assert.ok(
    step,
    `deploy job 缺少步骤「${name}」，实际步骤：${steps.map((s) => s.name).join(' | ')}`,
  );
  return step;
}

// ─────────────────────────────────────────────────────────────────────────────
// 冒烟测试夹具：真实 deploy-ssr.sh + 生产目录哨兵 + curl 替身 + 输入清单
// ─────────────────────────────────────────────────────────────────────────────

const GOOD_ROUTES = [
  { url: `${SSR_BASE}/`, status: 200, body: 'home.html', contentType: 'text/html; charset=utf-8' },
  {
    url: `${SSR_BASE}/posts/`,
    status: 200,
    body: 'posts-list.html',
    contentType: 'text/html; charset=utf-8',
  },
  { url: ARTICLE_URL, status: 200, body: 'article.html', contentType: 'text/html; charset=utf-8' },
  {
    url: SEARCH_URL,
    status: 200,
    body: 'search-ok.json',
    contentType: 'application/json; charset=utf-8',
  },
];

// 同一套夹具按不同 SSR 基地址生成（生产 SSR 可能绑定 10.255.0.1 这类宿主本地地址）。
function routesFor(base) {
  return [
    { url: `${base}/`, status: 200, body: 'home.html', contentType: 'text/html; charset=utf-8' },
    { url: `${base}/posts/`, status: 200, body: 'posts-list.html', contentType: 'text/html; charset=utf-8' },
    {
      url: `${base}/posts/${ARTICLE_SLUG}`,
      status: 200,
      body: 'article.html',
      contentType: 'text/html; charset=utf-8',
    },
    { url: SEARCH_URL, status: 200, body: 'search-ok.json', contentType: 'application/json; charset=utf-8' },
  ];
}

function materializeRoute(route) {
  if (!route) return route;
  const materialized = { ...route };
  if (materialized.body) {
    materialized.bodyFile = fixture(materialized.body);
    delete materialized.body;
  }
  return materialized;
}

function withRoute(routes, url, patch) {
  return routes.map((route) => (route.url === url ? { ...route, ...patch } : route));
}

function snapshotTree(dir) {
  const snapshot = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const key = path.relative(dir, full);
      if (entry.isDirectory()) {
        snapshot[`${key}/`] = 'dir';
        walk(full);
      } else {
        snapshot[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir);
  return snapshot;
}

function createHarness(t, { routes = GOOD_ROUTES, fallback } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 生产目录：冒烟只读，任何改动（含 staging 目录）都必须能被快照发现。
  const deployRoot = path.join(root, 'current');
  const installedScript = path.join(deployRoot, 'scripts', 'deploy-ssr.sh');
  fs.mkdirSync(path.dirname(installedScript), { recursive: true });
  fs.copyFileSync(DEPLOY_SCRIPT, installedScript);
  fs.chmodSync(installedScript, 0o755);
  fs.mkdirSync(path.join(deployRoot, 'astro', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(deployRoot, 'dist', 'client'), { recursive: true });
  fs.mkdirSync(path.join(deployRoot, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(deployRoot, 'dist', 'client', 'app.js'), 'client-bundle');
  fs.writeFileSync(path.join(deployRoot, '.env.ssr'), 'HOST=127.0.0.1\nPORT=4321\n');

  const tmpRoot = path.join(root, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });

  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const curlWrapper = path.join(binDir, 'curl');
  fs.writeFileSync(curlWrapper, `#!/bin/sh\nexec "${process.execPath}" "${CURL_STUB}" "$@"\n`);
  fs.chmodSync(curlWrapper, 0o755);
  // systemd/睡眠替身：部署路径会 restart/sleep 4，冒烟只读 systemctl show。
  fs.writeFileSync(
    path.join(binDir, 'systemctl'),
    [
      '#!/bin/sh',
      'case "${1:-}" in',
      '  show) printf "%s\\n" "${SMOKE_STUB_SYSTEMD_ENV:-}" ;;',
      '  is-active) echo active ;;',
      '  status) echo "stub systemctl status" ;;',
      '  *) : ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(path.join(binDir, 'systemctl'), 0o755);
  fs.writeFileSync(path.join(binDir, 'sleep'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(binDir, 'sleep'), 0o755);
  // 生产机上没有运行中的 admin-auth 容器：ESA 清理应告警跳过而不是失败。
  fs.writeFileSync(path.join(binDir, 'docker'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(binDir, 'docker'), 0o755);

  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      routes: routes.map(materializeRoute),
      fallback: materializeRoute(
        fallback ?? { status: 404, body: 'article-plain-h1.html', contentType: 'text/html' },
      ),
    }),
  );

  const curlLog = path.join(root, 'curl.log');
  const evidenceDir = path.join(root, 'evidence');

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    DEPLOY_ROOT: deployRoot,
    DEPLOY_TMP_ROOT: tmpRoot,
    DEPLOY_LOCK_FILE: path.join(root, 'blog-deploy.lock'),
    RELEASE_ID: 'abc123def456-42-1',
    SMOKE_SSR_BASE: SSR_BASE,
    SMOKE_API_BASE: API_BASE,
    SMOKE_EVIDENCE_DIR: evidenceDir,
    SMOKE_STUB_MANIFEST: manifestPath,
    SMOKE_STUB_LOG: curlLog,
    SMOKE_TIMEOUT: '2',
  };

  return { root, deployRoot, installedScript, tmpRoot, curlLog, evidenceDir, env };
}

function runSmoke(harness, extraEnv = {}) {
  const result = spawnSync('bash', [harness.installedScript, '--smoke-only'], {
    env: { ...harness.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function readCurlLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

// 构造一个最小可校验制品（client/ + server/ + sha256），供部署路径测试真实解包。
function packArtifact(outDir, releaseId) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'release-smoke-dist-'));
  fs.mkdirSync(path.join(src, 'client'), { recursive: true });
  fs.mkdirSync(path.join(src, 'server'), { recursive: true });
  fs.writeFileSync(path.join(src, 'client', 'asset.txt'), 'asset');
  fs.writeFileSync(path.join(src, 'server', 'entry.mjs'), 'entry');
  fs.mkdirSync(outDir, { recursive: true });
  const tarName = `dist_pkg-${releaseId}.tar.gz`;
  const tarPath = path.join(outDir, tarName);
  const tar = spawnSync('tar', ['-czf', tarPath, '-C', src, 'client', 'server'], { encoding: 'utf8' });
  assert.equal(tar.status, 0, `构造测试制品失败: ${tar.stderr}`);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
  const shaPath = `${tarPath}.sha256`;
  fs.writeFileSync(shaPath, `${hash}  ${tarName}\n`);
  fs.rmSync(src, { recursive: true, force: true });
  return { tarPath, shaPath, tarName };
}

// 真实执行部署路径（校验制品 → 锁 → 解包 → rsync → 重启 → 冒烟），
// 只把 DEPLOY_ROOT / 临时目录 / 锁 / 外部命令重定向到测试替身。
function runDeploy(harness) {
  const artifact = packArtifact(harness.root, harness.env.RELEASE_ID);
  const result = spawnSync('bash', [harness.installedScript], {
    env: { ...harness.env, DIST_PKG_TAR: artifact.tarPath, DIST_PKG_SHA256: artifact.shaPath },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    artifact,
  };
}

function evidenceFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

// 冒烟安全边界：只发 GET、只打本机回环、不带任何写入参数。
const WRITE_FLAGS = /^(?:-X|--request|--data|--data-raw|--data-binary|-d|-F|--form|--upload-file|-T)$/;

function assertReadOnlyLoopbackCalls(calls) {
  assert.ok(calls.length > 0, '冒烟没有发起任何请求（无法证明冒烟真的执行）');
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.protocol, 'http:', `冒烟必须走本机回环 HTTP，实际 ${call.url}`);
    assert.ok(
      ['127.0.0.1', '::1', 'localhost'].includes(url.hostname),
      `冒烟目标必须是本机回环地址，实际 ${url.hostname}`,
    );
    for (const arg of call.argv) {
      assert.doesNotMatch(arg, WRITE_FLAGS, `冒烟携带了写入类参数：${arg}`);
      assert.doesNotMatch(arg, /^(?:POST|PUT|PATCH|DELETE)$/i, `冒烟不是 GET 语义：${arg}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 正常路径
// ─────────────────────────────────────────────────────────────────────────────

test('--smoke-only：首页/文章详情/公开 API 全部通过时退出 0，且不改动生产目录', (t) => {
  const h = createHarness(t);
  const before = snapshotTree(h.deployRoot);

  const result = runSmoke(h);
  assert.equal(result.status, 0, `冒烟失败：\n${result.output}`);

  assert.match(result.stdout, /SMOKE OK: 首页/, '缺少首页通过结论');
  assert.match(result.stdout, new RegExp(`SMOKE OK: 文章详情页[^\\n]*${ARTICLE_SLUG}`), '缺少文章详情页通过结论');
  assert.match(result.stdout, /SMOKE OK: 公开 API \/api\/search/, '缺少公开 API 通过结论');
  assert.match(result.stdout, /SMOKE DONE/, '缺少冒烟结束标记');

  // 证据：每个检查项的状态码/响应头/响应体都落盘，便于失败时排查。
  assert.deepEqual(
    evidenceFiles(h.evidenceDir),
    [
      'api-search.body',
      'api-search.headers',
      'api-search.meta',
      'article.body',
      'article.headers',
      'article.meta',
      'home.body',
      'home.headers',
      'home.meta',
      'posts-links.txt',
      'posts-list.body',
      'posts-list.headers',
      'posts-list.meta',
    ],
    '证据文件不完整',
  );
  assert.match(
    fs.readFileSync(path.join(h.evidenceDir, 'article.meta'), 'utf8'),
    /status=200 fetched=1/,
    '证据里没有记录文章页的真实状态码',
  );

  // 冒烟只读：生产目录逐字节不变，也没有创建发布临时目录/抢发布锁。
  assert.deepEqual(snapshotTree(h.deployRoot), before, '冒烟改动了生产目录');
  assert.deepEqual(fs.readdirSync(h.tmpRoot), [], '冒烟创建了部署临时目录');

  assertReadOnlyLoopbackCalls(readCurlLog(h.curlLog));
});

test('已发布文章从列表页 SSR 链接发现，而不是硬编码 slug', (t) => {
  const slug = 'another-post';
  const routes = [
    ...GOOD_ROUTES,
    {
      url: `${SSR_BASE}/posts/${slug}`,
      status: 200,
      body: 'article.html',
      contentType: 'text/html; charset=utf-8',
    },
  ].filter((route) => route.url !== `${SSR_BASE}/posts/${ARTICLE_SLUG}`);
  const h = createHarness(t, { routes });

  // 列表页第一条真实文章链接换成 another-post，冒烟必须跟随列表页去取它。
  const listHtml = fs.readFileSync(fixture('posts-list.html'), 'utf8').replaceAll(ARTICLE_SLUG, slug);
  const listPath = path.join(h.root, 'posts-list-renamed.html');
  fs.writeFileSync(listPath, listHtml);
  const manifest = JSON.parse(fs.readFileSync(h.env.SMOKE_STUB_MANIFEST, 'utf8'));
  manifest.routes = manifest.routes.map((route) =>
    route.url === `${SSR_BASE}/posts/` ? { ...route, bodyFile: listPath } : route,
  );
  fs.writeFileSync(h.env.SMOKE_STUB_MANIFEST, JSON.stringify(manifest));

  const result = runSmoke(h);
  assert.equal(result.status, 0, `冒烟失败：\n${result.output}`);
  assert.ok(
    readCurlLog(h.curlLog).some((call) => call.url === `${SSR_BASE}/posts/${slug}`),
    '冒烟没有跟随列表页取真实文章详情页',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 失败即非零并保留证据
// ─────────────────────────────────────────────────────────────────────────────

test('首页非 200：立即非零，结论指向证据目录且证据被保留', (t) => {
  const h = createHarness(t, { routes: withRoute(GOOD_ROUTES, `${SSR_BASE}/`, { status: 500 }) });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '首页 500 却返回成功');
  assert.match(result.output, /SMOKE FAIL/, '缺少失败结论');
  assert.match(result.output, /首页/, '失败结论没有指出首页');
  assert.ok(result.output.includes(h.evidenceDir), '失败结论没有给出证据目录');
  assert.ok(fs.existsSync(path.join(h.evidenceDir, 'home.body')), '失败后证据未保留');
});

test('文章列表页没有文章链接：非零（不能用「没有文章」跳过真实文章校验）', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, `${SSR_BASE}/posts/`, { body: 'posts-list-empty.html' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '列表页没有文章链接却返回成功');
  assert.match(result.output, /SMOKE FAIL: 文章详情页/, '失败结论没有指向文章详情页校验');
  assert.match(result.output, /没有可用的 \/posts\/<slug> 链接/, '失败原因不可诊断');
  assert.ok(
    fs.existsSync(path.join(h.evidenceDir, 'posts-list.body')),
    '列表页响应体未作为证据保留',
  );
});

test('文章详情页 500：非零并指出具体文章 URL', (t) => {
  const h = createHarness(t, { routes: withRoute(GOOD_ROUTES, ARTICLE_URL, { status: 500 }) });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '文章页 500 却返回成功');
  assert.match(result.output, /SMOKE FAIL: 文章详情页/, '失败结论没有指出文章详情页');
  assert.ok(result.output.includes(ARTICLE_URL), '失败结论没有指出具体文章 URL');
  assert.match(result.output, /实际 500/, '失败结论没有带实际状态码');
  assert.ok(fs.existsSync(path.join(h.evidenceDir, 'article.body')), '文章页响应体未保留');
});

test('文章页 200 但没有 <h1> 标题元素：非零（只查 200 会放过空壳页）', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, ARTICLE_URL, { body: 'article-without-h1.html' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '文章页缺少标题元素却返回成功');
  assert.match(result.output, /缺少 <h1> 标题元素/, '失败原因不可诊断');
});

test('文章页 200 有 <h1> 但不是文章标题元素（404 页）：非零', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, ARTICLE_URL, { body: 'article-plain-h1.html' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '把 404 页当成文章详情页却返回成功');
  assert.match(result.output, /post-title/, '失败原因没有指出缺失的标题元素标记');
});

test('公开 API 返回 200 但 JSON 结构不符：非零并指出缺失字段', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, SEARCH_URL, { body: 'search-wrong-shape.json' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, 'API 结构不符却返回成功');
  assert.match(result.output, /SMOKE FAIL: 公开 API \/api\/search/, '失败结论没有指出公开 API');
  assert.match(result.output, /results/, '失败结论没有指出缺失的 results 字段');
  assert.ok(fs.existsSync(path.join(h.evidenceDir, 'api-search.body')), 'API 响应体未保留');
});

test('公开 API 返回错误 JSON：非零（错误响应不能当成功结构）', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, SEARCH_URL, { body: 'search-error.json' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, 'API 返回错误 JSON 却返回成功');
  assert.match(result.output, /公开 API \/api\/search/, '失败结论没有指出公开 API');
});

test('公开 API 返回 500：非零（不得把 5xx 当结构通过）', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, SEARCH_URL, { status: 500, body: 'search-error.json' }),
  });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, 'API 500 却返回成功');
  assert.match(result.output, /实际 500/, '失败结论没有带实际状态码');
});

test('公开 API 返回格式化 JSON（含空白）仍判通过：结构断言不依赖紧凑序列化', (t) => {
  const h = createHarness(t, {
    routes: withRoute(GOOD_ROUTES, SEARCH_URL, { body: 'search-pretty.json' }),
  });

  const result = runSmoke(h);
  assert.equal(result.status, 0, `格式化 JSON 被误判为失败：\n${result.output}`);
});

test('严格模式：完全没有 HTTP 响应时非零（空证据不能当成 200 通过）', (t) => {
  const h = createHarness(t, { routes: GOOD_ROUTES.map((route) => ({ ...route, silent: true })) });

  const result = runSmoke(h);
  assert.notEqual(result.status, 0, '没有任何 HTTP 响应却返回成功');
  assert.match(result.output, /没有取得真实 HTTP 响应/, '失败原因不可诊断');
  assert.match(result.output, /严格冒烟视为失败/, '失败结论没有说明严格模式');
});

test('未显式指定冒烟基地址时跟随 SSR unit 的真实 HOST（生产可能绑定宿主本地地址）', (t) => {
  const host = '10.99.0.7';
  const h = createHarness(t, { routes: routesFor(`http://${host}:4321`) });

  const result = runSmoke(h, {
    SMOKE_SSR_BASE: '',
    SMOKE_API_BASE: '',
    SMOKE_STUB_SYSTEMD_ENV: `Environment=HOST=${host} PORT=4321 PB_SERVER_URL=http://127.0.0.1:18080`,
  });
  assert.equal(result.status, 0, `冒烟失败：\n${result.output}`);
  assert.equal(
    readCurlLog(h.curlLog)[0].url,
    `http://${host}:4321/`,
    '冒烟没有按 unit 的 HOST 校验 SSR',
  );
});

test('unit 没有 HOST 时回落 .env.ssr；通配绑定回落 127.0.0.1', (t) => {
  const fromEnvFile = createHarness(t);
  const envFileResult = runSmoke(fromEnvFile, {
    SMOKE_SSR_BASE: '',
    SMOKE_API_BASE: '',
    SMOKE_STUB_SYSTEMD_ENV: '',
  });
  assert.equal(envFileResult.status, 0, `回落 .env.ssr 失败：\n${envFileResult.output}`);
  assert.equal(readCurlLog(fromEnvFile.curlLog)[0].url, `${SSR_BASE}/`, '没有按 .env.ssr 的 HOST= 校验 SSR');

  const wildcard = createHarness(t);
  const wildcardResult = runSmoke(wildcard, {
    SMOKE_SSR_BASE: '',
    SMOKE_API_BASE: '',
    SMOKE_STUB_SYSTEMD_ENV: 'Environment=HOST=0.0.0.0 PORT=4321',
  });
  assert.equal(wildcardResult.status, 0, `通配绑定回落 loopback 失败：\n${wildcardResult.output}`);
  assert.equal(
    readCurlLog(wildcard.curlLog)[0].url,
    `${SSR_BASE}/`,
    '通配绑定（0.0.0.0）应回落到 127.0.0.1',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 部署路径本身也走同一冒烟（不只 --smoke-only）
// ─────────────────────────────────────────────────────────────────────────────

test('部署路径全部通过：完成原地部署，并且冒烟证据留档', (t) => {
  const h = createHarness(t);
  const result = runDeploy(h);
  assert.equal(result.status, 0, `部署路径失败：\n${result.output}`);
  assert.match(result.stdout, /SMOKE OK: 首页/);
  assert.match(result.stdout, /SMOKE OK: 文章详情页/);
  assert.match(result.stdout, /SMOKE OK: 公开 API/);
  assert.match(result.stdout, /ALL DONE/);

  // 生产目录更新成功 + 本次发布的临时目录被 trap 清理。
  assert.ok(fs.existsSync(path.join(h.deployRoot, 'dist', 'client', 'asset.txt')), '部署未落到生产目录');
  assert.ok(
    !fs.existsSync(path.join(h.tmpRoot, `blog-deploy-${h.env.RELEASE_ID}`)),
    '部署结束后未清理本次临时目录',
  );
  // 证据不被 EXIT trap 一起删掉。
  assert.ok(fs.existsSync(path.join(h.evidenceDir, 'home.body')), '部署成功后冒烟证据被误删');
});

test('部署路径同样硬门禁：文章页 500 时部署整体非零，证据保留', (t) => {
  const h = createHarness(t, { routes: withRoute(GOOD_ROUTES, ARTICLE_URL, { status: 500 }) });
  const result = runDeploy(h);

  assert.notEqual(result.status, 0, '文章页 500 时部署仍返回成功');
  assert.match(result.output, /SMOKE FAIL: 文章详情页/, '部署路径没有执行文章详情页硬门禁');
  assert.ok(result.output.includes(h.evidenceDir), '失败结论没有给出证据目录');
  assert.ok(fs.existsSync(path.join(h.evidenceDir, 'article.body')), '部署失败后文章页证据未保留');
  assert.ok(
    !fs.existsSync(path.join(h.tmpRoot, `blog-deploy-${h.env.RELEASE_ID}`)),
    '部署失败后未清理本次临时目录',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. CI 的 deploy 末尾冒烟步骤
// ─────────────────────────────────────────────────────────────────────────────
test('deploy 末尾存在独立冒烟步骤：位于部署之后、固定主机指纹、有超时、无 continue-on-error', () => {
  const steps = deploySteps();
  const deployStep = findStep(steps, DEPLOY_STEP_NAME);
  const smokeStep = findStep(steps, SMOKE_STEP_NAME);

  assert.ok(
    steps.indexOf(smokeStep) > steps.indexOf(deployStep),
    '冒烟步骤必须在部署步骤之后执行',
  );
  assert.equal(steps.at(-1), smokeStep, '冒烟步骤必须是 deploy job 的最后一步');
  assert.match(String(smokeStep.uses), /^appleboy\/ssh-action@v\d+\.\d+\.\d+$/, '冒烟步骤 action 形态变化');
  assert.equal(
    smokeStep.with?.fingerprint,
    '${{ secrets.SSH_FINGERPRINT }}',
    '冒烟步骤必须固定主机指纹，不得 TOFU',
  );
  const timeout = Number(smokeStep['timeout-minutes']);
  assert.ok(Number.isInteger(timeout) && timeout >= 1 && timeout <= 10, `冒烟步骤 timeout-minutes 不合理：${smokeStep['timeout-minutes']}`);
  assert.equal(smokeStep['continue-on-error'], undefined, '冒烟步骤不得设置 continue-on-error');

  const script = String(smokeStep.with?.script ?? '');
  assert.match(script, /--smoke-only/, '冒烟步骤没有调用 deploy-ssr.sh --smoke-only');
  assert.match(script, /set -eu/, '远端脚本必须保持 POSIX sh 的 set -eu');
  assert.doesNotMatch(script, /pipefail|\[\[|\bsource\b|function\s+\w+/, '远端脚本混入了 bash 专属语法');
  assert.match(script, /SMOKE_EVIDENCE_DIR/, '冒烟步骤没有声明证据目录');

  // 旧流水线的公网首页硬门禁仍然保留（不能为了新冒烟删掉既有门禁）。
  const deployScript = String(deployStep.with?.script ?? deployStep.run ?? '');
  assert.match(deployScript, /Web smoke/, '部署步骤丢失了公网首页冒烟硬门禁');
});

test('CI 冒烟步骤在 POSIX shell 下执行：全通过 → 0，文章页失败 → 非零', (t) => {
  const script = String(findStep(deploySteps(), SMOKE_STEP_NAME).with?.script ?? '');

  const good = createHarness(t);
  const goodResult = spawnSync(POSIX_SHELL, ['-eu', '-c', script], {
    env: good.env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(
    goodResult.status,
    0,
    `POSIX 冒烟步骤执行失败：\n${goodResult.stdout ?? ''}${goodResult.stderr ?? ''}`,
  );
  assert.match(`${goodResult.stdout ?? ''}`, /SMOKE OK/, '冒烟步骤没有输出通过结论');

  const bad = createHarness(t, { routes: withRoute(GOOD_ROUTES, ARTICLE_URL, { status: 503 }) });
  const badResult = spawnSync(POSIX_SHELL, ['-eu', '-c', script], {
    env: bad.env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.notEqual(badResult.status, 0, '文章页 503 时 CI 冒烟步骤仍返回成功');
  assert.match(
    `${badResult.stdout ?? ''}${badResult.stderr ?? ''}`,
    /SMOKE FAIL: 文章详情页/,
    'CI 冒烟失败时没有可诊断结论',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. 发布清单模板
// ─────────────────────────────────────────────────────────────────────────────

test('发布清单模板覆盖前端依赖面、Expand-and-Contract 顺序与只回退前端', () => {
  assert.ok(fs.existsSync(CHECKLIST_PATH), '缺少 docs/RELEASE_CHECKLIST.md');
  const text = fs.readFileSync(CHECKLIST_PATH, 'utf8');

  for (const required of [
    'pb_migrations',
    'pb_hooks',
    '环境变量',
    '接口字段',
    'Expand',
    'Contract',
    '旧前端',
    '新前端',
    '只回退前端',
    '/api/search',
    'post-title',
    'SMOKE_EVIDENCE_DIR',
  ]) {
    assert.ok(text.includes(required), `发布清单缺少必要内容：${required}`);
  }

  // Expand-and-Contract 的四步顺序必须可照着执行（先后端后前端）。
  // 只在「上线顺序」章节内比较顺序，避免被上文表格/说明里出现的同一名词误判。
  const expandHeading = text.match(/^## .*Expand-and-Contract.*$/m);
  assert.ok(expandHeading, '发布清单缺少 Expand-and-Contract 章节标题');
  const expandStart = expandHeading.index;
  const nextSection = text.indexOf('\n## ', expandStart + 1);
  const expandSection = text.slice(expandStart, nextSection === -1 ? undefined : nextSection);
  const expandIndex = expandSection.indexOf('先部署');
  const oldFrontendIndex = expandSection.indexOf('旧前端');
  const newFrontendIndex = expandSection.indexOf('再发布新前端');
  const contractIndex = expandSection.indexOf('待新前端稳定');
  assert.ok(expandIndex >= 0 && oldFrontendIndex > expandIndex, '清单缺少「先后端、再旧前端验证」的顺序');
  assert.ok(newFrontendIndex > oldFrontendIndex, '清单顺序错误：新前端必须晚于旧前端验证');
  assert.ok(contractIndex > newFrontendIndex, '清单缺少最后的 contract 清理步骤');

  // 三条演练路径（验收要求）。
  assert.match(text, /旧前端\s*\+\s*新后端/, '清单缺少「旧前端 + 新后端」演练路径');
  assert.match(text, /新前端\s*\+\s*新后端/, '清单缺少「新前端 + 新后端」演练路径');
  assert.match(text, /仅回退前端/, '清单缺少「仅回退前端」演练路径');
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 既有部署契约不倒退（版本 / 哈希自洽，CI 与生产脚本同源）
// ─────────────────────────────────────────────────────────────────────────────

function deployScriptContentHash(scriptText) {
  return crypto
    .createHash('sha256')
    .update(
      scriptText
        .split('\n')
        .filter((line) => !/^DEPLOY_SCRIPT_SHA256="[a-f0-9]{64}"$/.test(line))
        .join('\n'),
    )
    .digest('hex');
}

test('deploy-ssr.sh 版本与内容哈希自洽，CI 的 EXPECTED_DEPLOY_SCRIPT_SHA256 与之一致', () => {
  const scriptText = fs.readFileSync(DEPLOY_SCRIPT, 'utf8');
  const versionMatch = scriptText.match(/^DEPLOY_SCRIPT_VERSION="([^"]+)"$/m);
  assert.ok(versionMatch, 'deploy-ssr.sh 缺少列首 DEPLOY_SCRIPT_VERSION 常量');
  assert.match(versionMatch[1], /^\d{4}-\d{2}-\d{2}\.\d+$/, `版本号形态异常：${versionMatch[1]}`);

  const hashMatch = scriptText.match(/^DEPLOY_SCRIPT_SHA256="([a-f0-9]{64})"$/m);
  assert.ok(hashMatch, 'deploy-ssr.sh 缺少列首 DEPLOY_SCRIPT_SHA256');
  assert.equal(hashMatch[1], deployScriptContentHash(scriptText), '登记哈希必须等于规范化脚本内容');

  const workflowText = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const expectedMatch = workflowText.match(/^\s*EXPECTED_DEPLOY_SCRIPT_SHA256="([a-f0-9]{64})"$/m);
  assert.ok(expectedMatch, 'CI 远端步骤缺少 EXPECTED_DEPLOY_SCRIPT_SHA256 常量');
  assert.equal(expectedMatch[1], hashMatch[1], 'CI 哈希与脚本登记哈希不一致');
});
