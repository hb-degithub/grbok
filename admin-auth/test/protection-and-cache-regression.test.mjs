import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const hooksDir = join(repoRoot, 'pb_hooks');
const require = createRequire(import.meta.url);

function listJsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...listJsFiles(full));
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('pb_hooks 所有 require 目标模块在仓库中真实存在（防止误删 protection_lib 等依赖）', () => {
  const missing = [];
  for (const file of listJsFiles(hooksDir)) {
    const src = readFileSync(file, 'utf8');
    // Strip single-line comments so doc examples like require(__hooks + '/lib/...') are ignored
    const code = src.replace(/^\s*\/\/.*$/gm, '');
    for (const match of code.matchAll(/require\(([^)]+)\)/g)) {
      const expr = match[1].trim();
      let target = null;
      if (/^['"]\.\//.test(expr)) {
        target = resolve(dirname(file), expr.slice(1, -1));
      } else if (expr.includes('__hooks')) {
        const joined = expr
          .replace(/__hooks\s*\+\s*/g, '')
          .replace(/['"]\s*\+\s*['"]/g, '')
          .replace(/^['"]|['"]$/g, '');
        if (joined.startsWith('/')) {
          target = resolve(hooksDir, joined.slice(1));
        }
      }
      if (target && !existsSync(target)) {
        missing.push(`${file} -> ${expr} (missing ${target})`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('pb_hooks/monitor_api.pb.js 直接引用 /lib/protection_lib.js 且模块导出完整', () => {
  const monitorApi = readFileSync(join(hooksDir, 'monitor_api.pb.js'), 'utf8');
  assert.match(monitorApi, /\/lib\/protection_lib\.js/);
  assert.doesNotMatch(monitorApi, /'protection'\s*\+\s*'_lib\.js'/);

  const protectionLib = require(join(hooksDir, 'lib/protection_lib.js'));
  assert.equal(typeof protectionLib.saveSnapshot, 'function');
  assert.equal(typeof protectionLib.getPublicProtection, 'function');
  assert.equal(typeof protectionLib.getAdminProtection, 'function');
});

test('protection_lib.getPublicProtection 在无历史快照时返回 200 unavailable 而非 400/500', () => {
  const protectionLib = require(join(hooksDir, 'lib/protection_lib.js'));
  const prevApp = globalThis.$app;
  const prevCache = globalThis.__protectionPublicCache;
  try {
    delete globalThis.__protectionPublicCache;
    globalThis.$app = {
      dao: () => ({
        findRecordsByFilter: () => [],
      }),
    };
    let status = 0;
    let body = null;
    const e = {
      json(code, payload) {
        status = code;
        body = payload;
        return payload;
      },
    };
    protectionLib.getPublicProtection(e);
    assert.equal(status, 200);
    assert.equal(body.safeline.state, 'unavailable');
    assert.equal(body.safeline.detected, null);
    assert.equal(body.safeline.blocked, null);
    assert.equal(body.esa.state, 'unconfigured');
    assert.equal(body.challenge.state, 'unavailable');
  } finally {
    globalThis.$app = prevApp;
    globalThis.__protectionPublicCache = prevCache;
  }
});

test('scripts/purge-esa-cache.sh 与 edge-challenge-watch.sh 同时覆盖无尾斜杠与带尾斜杠公开路径', () => {
  const purgeScript = readFileSync(join(repoRoot, 'scripts/purge-esa-cache.sh'), 'utf8');
  for (const path of ['/stats', '/stats/', '/status', '/status/', '/posts', '/posts/']) {
    assert.ok(
      purgeScript.includes(`"https://hlydwz.com${path}"`),
      `purge-esa-cache.sh 缺少 ${path}`,
    );
  }

  const watchScript = readFileSync(join(repoRoot, 'scripts/edge-challenge-watch.sh'), 'utf8');
  for (const path of ['/stats', '/stats/', '/status', '/status/']) {
    assert.ok(
      new RegExp(`(?:^|\\s)${path.replace(/\//g, '\\/')}(?:\\s|"|$)`).test(watchScript),
      `edge-challenge-watch.sh 缺少 ${path}`,
    );
  }
});
