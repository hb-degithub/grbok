// O5 回归测试 — Caddy 静态资源缓存策略分层契约
// 计划依据：docs/superpowers/plans/2026-11-28-reader-experience-and-release.md 第 290-310 行（O5）。
//
// 根因：旧 Caddyfile 用单个 @static 把 `public, max-age=31536000, immutable`
// 套到全部 *.js/*.css/*.png/*.svg/*.ico …，于是 /favicon.svg、/favicon.ico、
// /pagefind/*、根目录地图 JSON 等同名更新会被浏览器强缓存一年。
//
// 期望：
//   - @hashed_static：仅 /_astro/*（文件名含内容哈希）→ immutable 一年；
//   - @fixed_static：/pagefind/* 与根图标/图片/地图 JSON 等固定路径 → 可重新验证短缓存，
//     并显式排除 /sw.js、/api/*、/_astro/*；
//   - Caddyfile.local 同步同一分层，并在注释里注明与生产配置的差异；
//   - 两份配置都能被 caddy 2.8.4 解析（由 tests/offline-cache/verify-cache-headers.mjs
//     与交付命令里的 `caddy validate` 实测，本文件只做静态契约）。
//
// 运行：
//   node --test tests/offline-cache/caddy-cache-policy.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROD_CADDYFILE = path.join(REPO_ROOT, 'Caddyfile');
const LOCAL_CADDYFILE = path.join(REPO_ROOT, 'Caddyfile.local');

const IMMUTABLE = 'public, max-age=31536000, immutable';
const FIXED_POLICY = /^public, max-age=\d+, must-revalidate$/;

/**
 * 取出命名的 matcher / handle 块。支持两种合法写法：
 *   - 单行 matcher：`@hashed_static path /_astro/*`
 *   - 花括号块：`@fixed_static { ... }` / `handle @x { ... }`
 * 花括号按配平计数，避免正则贪婪匹配把后面的 handle 吞进来。
 */
function extractBlock(source, headerPattern) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => headerPattern.test(line));
  assert.notEqual(start, -1, `找不到配置块：${headerPattern}`);
  // 单行 matcher（没有 { ）直接返回该行，供 /path/ 断言。
  if (!lines[start].includes('{')) {
    return lines[start];
  }

  let depth = 0;
  const collected = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    collected.push(line);
    depth += (line.match(/\{/g) ?? []).length;
    depth -= (line.match(/\}/g) ?? []).length;
    if (depth === 0 && i > start) {
      return collected.join('\n');
    }
  }
  assert.fail(`配置块未闭合：${headerPattern}`);
}

function readConfig(file) {
  return fs.readFileSync(file, 'utf8');
}

function assertFixedStaticPolicy(block, label) {
  const cacheControl = block.match(/Cache-Control\s+"([^"]+)"/);
  assert.ok(cacheControl, `${label} 必须显式设置 Cache-Control`);
  assert.match(
    cacheControl[1],
    FIXED_POLICY,
    `${label} 的固定路径资源必须使用「短 max-age + must-revalidate」，实际：${cacheControl[1]}`
  );
  assert.doesNotMatch(
    block,
    /immutable/,
    `${label} 的固定路径资源不得再使用 immutable（同名更新会长期不可见）`
  );
}

test('生产 Caddyfile：/_astro/* 哈希产物保持 immutable', () => {
  const source = readConfig(PROD_CADDYFILE);
  const matcher = extractBlock(source, /^\s*@hashed_static\b/);
  const handle = extractBlock(source, /^\s*handle\s+@hashed_static\b/);

  assert.match(matcher, /path\s+\/_astro\/\*/, '@hashed_static 必须精确匹配 /_astro/*');
  assert.match(handle, new RegExp(`Cache-Control\\s+"${IMMUTABLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(handle, /file_server/);
});

test('生产 Caddyfile：固定路径静态资源改为可重新验证短缓存，并排除 sw.js/api/_astro', () => {
  const source = readConfig(PROD_CADDYFILE);
  const matcher = extractBlock(source, /^\s*@fixed_static\b/);
  const handle = extractBlock(source, /^\s*handle\s+@fixed_static\b/);

  for (const required of ['*.js', '*.svg', '*.ico', '*.png', '*.jpg', '*.json']) {
    assert.ok(
      matcher.includes(required),
      `@fixed_static 必须覆盖 ${required}（固定路径图标/图片/地图 JSON）`
    );
  }
  const notPath = matcher.match(/not path (.+)/);
  assert.ok(notPath, '@fixed_static 必须有 not path 排除项');
  for (const excluded of ['/sw.js', '/api/*', '/_astro/*']) {
    assert.ok(notPath[1].includes(excluded), `@fixed_static 必须排除 ${excluded}`);
  }

  assertFixedStaticPolicy(handle, '生产 @fixed_static');
});

test('生产 Caddyfile：immutable 只留给哈希产物，旧的笼统 @static 已移除', () => {
  const source = readConfig(PROD_CADDYFILE);

  assert.doesNotMatch(
    source,
    /^\s*@static\s*\{/m,
    '旧的 @static（把 immutable 套到全部后缀）必须被 @hashed_static/@fixed_static 取代'
  );

  const immutableOwners = [...source.matchAll(/Cache-Control\s+"([^"]*immutable[^"]*)"/g)].map(
    (match) => match[1]
  );
  assert.deepEqual(immutableOwners, [IMMUTABLE], '整份配置只允许哈希产物使用 immutable');

  // 该 immutable 必须出现在 @hashed_static 的 handle 里，而不是别处。
  const hashedHandle = extractBlock(source, /^\s*handle\s+@hashed_static\b/);
  assert.ok(hashedHandle.includes(IMMUTABLE));
});

test('Caddyfile.local：同步哈希/固定路径分层，并注明与生产差异', () => {
  const source = readConfig(LOCAL_CADDYFILE);

  const hashedMatcher = extractBlock(source, /^\s*@hashed_static\b/);
  const hashedHandle = extractBlock(source, /^\s*handle\s+@hashed_static\b/);
  assert.match(hashedMatcher, /path\s+\/_astro\/\*/, '本地也必须精确匹配 /_astro/*');
  assert.match(hashedHandle, /Cache-Control\s+"public, max-age=31536000, immutable"/);

  const fixedMatcher = extractBlock(source, /^\s*@fixed_static\b/);
  const fixedHandle = extractBlock(source, /^\s*handle\s+@fixed_static\b/);
  assert.ok(fixedMatcher.includes('*.svg') && fixedMatcher.includes('*.json'), '本地 @fixed_static 必须覆盖固定路径静态资源');
  const notPath = fixedMatcher.match(/not path (.+)/);
  assert.ok(notPath, '本地 @fixed_static 必须有 not path 排除项');
  for (const excluded of ['/sw.js', '/api/*', '/_astro/*']) {
    assert.ok(notPath[1].includes(excluded), `本地 @fixed_static 必须排除 ${excluded}`);
  }
  assertFixedStaticPolicy(fixedHandle, '本地 @fixed_static');

  assert.doesNotMatch(source, /^\s*@static\s*\{/m, '本地旧的笼统 @static 必须被分层取代');
  assert.ok(
    /(与生产|生产差异|差异)[^\n]*/.test(source),
    'Caddyfile.local 必须注释说明与生产配置的差异（本次为 SW 无本地 handle / 固定策略一致）'
  );
});
