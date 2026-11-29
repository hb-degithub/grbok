// O5 · Caddy 静态资源缓存策略实测（真实 caddy 2.8.4 容器 + 真实响应头）
//
// 计划依据：docs/superpowers/plans/2026-11-28-reader-experience-and-release.md 第 290-310 行（O5）。
//
// 为什么单独一个脚本：Playwright 的 webServer 直接跑 Astro SSR，不经过 Caddy，
// 测不到代理层的缓存头。这里把仓库里 **真实的** @hashed_static / @fixed_static /
// handle /sw.js 配置块原样抽出来，交给 caddy:2.8.4-alpine 起一个临时站点，
// 再用 HTTP 实测响应头：
//   - /_astro/*（内容哈希）            → public, max-age=31536000, immutable
//   - /favicon.svg、/pagefind/*、地图 JSON → 可重新验证短缓存（非 immutable）
//       · 带 ETag / Last-Modified；
//       · If-None-Match / If-Modified-Since 命中时 304；
//       · 同名文件内容更新后 ETag 变化且立即返回新内容（不再被缓存一年）。
//   - /sw.js                          → no-store（不得被长缓存）
//   - /api/*                          → 不落入固定路径规则（交给反代/PB）
//
// 依赖：docker（镜像 caddy:2.8.4-alpine，与生产一致）。
// 运行：
//   node tests/offline-cache/verify-cache-headers.mjs
// 退出码：0 全部通过；1 有用例失败；2 环境缺少 docker/镜像（未验证，不是通过）。
//
// 配置块抽取失败会直接报错——故意不在这里复制一份规则，
// 避免测试配置与生产 Caddyfile 漂移后仍然「全绿」。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CADDYFILE = path.join(REPO_ROOT, 'Caddyfile');
const IMAGE = 'caddy:2.8.4-alpine';
const CONTAINER = `o5-cache-verify-${process.pid}`;

const IMMUTABLE = 'public, max-age=31536000, immutable';
const FIXED_POLICY_RE = /^public, max-age=\d+, must-revalidate$/;

function fail(message) {
  console.error(`FAIL  ${message}`);
  failures += 1;
}

function pass(message) {
  console.log(`PASS  ${message}`);
}

let failures = 0;

/** 与 caddy-cache-policy.test.mjs 相同的抽取（支持单行 matcher 与花括号块）。 */
function extractBlock(source, headerPattern, label) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => headerPattern.test(line));
  if (start === -1) {
    throw new Error(`Caddyfile 中找不到配置块：${label}（${headerPattern}）`);
  }
  if (!lines[start].includes('{')) return lines[start];

  let depth = 0;
  const collected = [];
  for (let i = start; i < lines.length; i += 1) {
    collected.push(lines[i]);
    depth += (lines[i].match(/\{/g) ?? []).length;
    depth -= (lines[i].match(/\}/g) ?? []).length;
    if (depth === 0 && i > start) return collected.join('\n');
  }
  throw new Error(`配置块未闭合：${label}`);
}

function dockerAvailable() {
  const result = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`SKIP  找不到 docker 镜像 ${IMAGE}，本次未做真实响应头验证（不是通过）。`);
    console.error('       准备镜像：docker pull caddy:2.8.4-alpine');
    return false;
  }
  return true;
}

function writeFixtureRoot(rootDir) {
  const hashedName = 'app.4f3d2a1b.js';
  const files = {
    [`_astro/${hashedName}`]: 'export const hash = "4f3d2a1b";\n',
    'pagefind/pagefind.js': 'export const pagefind = true;\n',
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><text>v1</text></svg>\n',
    'favicon.ico': 'ico-v1',
    'beian-police.png': 'png-v1',
    'china-provinces.json': '{"version":1}\n',
    'world-zh.json': '{"version":1}\n',
    'sw.js': '/* service worker */\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { hashedName, rootDir };
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 20_000;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/favicon.svg`);
      if (response.status === 200) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error?.message ?? String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`caddy 临时站点未就绪：${lastError}`);
}

async function main() {
  if (!dockerAvailable()) {
    process.exit(2);
  }

  const source = fs.readFileSync(CADDYFILE, 'utf8');
  // 抽取失败直接抛错：宁可环境/配置问题暴露，也不静默生成一份不同的规则。
  const hashedMatcher = extractBlock(source, /^\s*@hashed_static\b/, '@hashed_static');
  const hashedHandle = extractBlock(source, /^\s*handle\s+@hashed_static\b/, 'handle @hashed_static');
  const fixedMatcher = extractBlock(source, /^\s*@fixed_static\b/, '@fixed_static');
  const fixedHandle = extractBlock(source, /^\s*handle\s+@fixed_static\b/, 'handle @fixed_static');
  const swHandle = extractBlock(source, /^\s*handle\s+\/sw\.js\b/, 'handle /sw.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'o5-caddy-'));
  const rootDir = path.join(tmpDir, 'srv');
  const { hashedName } = writeFixtureRoot(rootDir);

  // 端口：默认 18097，被占用由 docker 报错暴露（不静默换端口）。
  const port = Number(process.env.O5_CADDY_PORT ?? 18097);
  const testCaddyfile = path.join(tmpDir, 'Caddyfile');
  fs.writeFileSync(
    testCaddyfile,
    [
      '{',
      '\tadmin off',
      '\tauto_https off',
      '}',
      ':8080 {',
      '\troot * /srv',
      hashedMatcher,
      hashedHandle,
      fixedMatcher,
      fixedHandle,
      swHandle,
      '\thandle {',
      '\t\trespond "PASS-THROUGH" 200',
      '\t}',
      '}',
      '',
    ].join('\n')
  );

  const baseUrl = `http://127.0.0.1:${port}`;
  let started = false;

  try {
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        `127.0.0.1:${port}:8080`,
        '-v',
        `${rootDir}:/srv:ro`,
        '-v',
        `${testCaddyfile}:/etc/caddy/Caddyfile:ro`,
        IMAGE,
        'caddy',
        'run',
        '--config',
        '/etc/caddy/Caddyfile',
        '--adapter',
        'caddyfile',
      ],
      { encoding: 'utf8' }
    );
    if (run.status !== 0) {
      throw new Error(`docker run 失败：${run.stderr || run.stdout}`);
    }
    started = true;
    await waitForServer(baseUrl);

    // 1) 哈希构建产物：immutable
    const hashed = await fetch(`${baseUrl}/_astro/${hashedName}`);
    const hashedCacheControl = hashed.headers.get('cache-control');
    hashedCacheControl === IMMUTABLE
      ? pass(`/_astro/* → Cache-Control: ${IMMUTABLE}`)
      : fail(`/_astro/* 期望 "${IMMUTABLE}"，实际 "${hashedCacheControl}"`);

    // 2) 固定路径资源：可重新验证短缓存 + ETag 304
    const fixedPaths = ['/favicon.svg', '/favicon.ico', '/beian-police.png', '/china-provinces.json', '/world-zh.json', '/pagefind/pagefind.js'];
    const first = await fetch(`${baseUrl}/favicon.svg`);
    const faviconCacheControl = first.headers.get('cache-control');
    FIXED_POLICY_RE.test(faviconCacheControl ?? '')
      ? pass(`/favicon.svg → Cache-Control: ${faviconCacheControl}`)
      : fail(`/favicon.svg 期望 "${'public, max-age=<短>, must-revalidate'}"，实际 "${faviconCacheControl}"`);

    for (const fixedPath of fixedPaths) {
      const response = await fetch(`${baseUrl}${fixedPath}`);
      const cacheControl = response.headers.get('cache-control');
      if (response.status !== 200) {
        fail(`${fixedPath} 期望 200，实际 ${response.status}`);
      } else if (!FIXED_POLICY_RE.test(cacheControl ?? '')) {
        fail(`${fixedPath} 期望可重新验证短缓存，实际 "${cacheControl}"`);
      } else if (!response.headers.get('etag')) {
        fail(`${fixedPath} 缺少 ETag，无法 304 复用`);
      } else {
        pass(`${fixedPath} → ${cacheControl}（ETag ${response.headers.get('etag')}）`);
      }
    }

    // 3) 条件请求：If-None-Match / If-Modified-Since → 304（未变化不重传）
    const etag = first.headers.get('etag');
    const lastModified = first.headers.get('last-modified');
    const notModifiedByEtag = await fetch(`${baseUrl}/favicon.svg`, {
      headers: { 'If-None-Match': etag ?? '"missing"' },
    });
    notModifiedByEtag.status === 304
      ? pass('If-None-Match 命中 → 304（同名图标未变化时复用缓存）')
      : fail(`If-None-Match 期望 304，实际 ${notModifiedByEtag.status}`);

    const notModifiedByDate = await fetch(`${baseUrl}/favicon.svg`, {
      headers: { 'If-Modified-Since': lastModified ?? new Date().toUTCString() },
    });
    notModifiedByDate.status === 304
      ? pass('If-Modified-Since 命中 → 304')
      : fail(`If-Modified-Since 期望 304，实际 ${notModifiedByDate.status}`);

    // 4) 同名文件更新：ETag 变化 + 立即返回新内容（旧策略下浏览器一年看不到）
    const faviconPath = path.join(rootDir, 'favicon.svg');
    const updated = '<svg xmlns="http://www.w3.org/2000/svg"><text>v2-updated</text></svg>\n';
    fs.writeFileSync(faviconPath, updated);
    const bumped = new Date(Date.now() + 60_000);
    fs.utimesSync(faviconPath, bumped, bumped);

    const afterUpdate = await fetch(`${baseUrl}/favicon.svg`);
    const newEtag = afterUpdate.headers.get('etag');
    const body = await afterUpdate.text();
    newEtag && newEtag !== etag
      ? pass(`同名图标更新后 ETag 变化：${etag} → ${newEtag}`)
      : fail(`同名图标更新后 ETag 未变化（旧 ${etag} / 新 ${newEtag}），无法判定新旧`);
    body.includes('v2-updated')
      ? pass('同名图标更新后立即返回新内容（无需清浏览器缓存）')
      : fail(`同名图标更新后仍返回旧内容：${body.slice(0, 60)}`);

    // 5) sw.js 不得被长缓存
    const sw = await fetch(`${baseUrl}/sw.js`);
    /no-cache|no-store/.test(sw.headers.get('cache-control') ?? '')
      ? pass(`/sw.js → ${sw.headers.get('cache-control')}`)
      : fail(`/sw.js 期望 no-cache/no-store，实际 "${sw.headers.get('cache-control')}"`);

    // 6) /api/* 不落入固定路径规则（生产由反代/PB 处理）
    const api = await fetch(`${baseUrl}/api/health`);
    const apiCacheControl = api.headers.get('cache-control');
    FIXED_POLICY_RE.test(apiCacheControl ?? '') || apiCacheControl === IMMUTABLE
      ? fail(`/api/* 不得命中静态缓存规则，实际 "${apiCacheControl}"`)
      : pass('/api/* 未被固定路径静态规则命中（交给反代/PB）');
  } finally {
    if (started) {
      spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8' });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('');
  if (failures > 0) {
    console.error(`O5 Caddy 响应头实测：${failures} 项失败`);
    process.exit(1);
  }
  console.log('O5 Caddy 响应头实测：全部通过');
}

main().catch((error) => {
  console.error(`ERROR ${error?.stack || error}`);
  spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8' });
  process.exit(1);
});
