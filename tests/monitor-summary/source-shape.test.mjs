// B12（2026-11-28 后端可靠性与性能计划第 12 项）公开状态读取形状契约。
//
// 缺陷（旧实现）：/api/public/status 每个目标各做 3 次查询——最新点 1 行、
// 24h 聚合把目标全部样本（1440 行）读进 JS 再算、最近 60 点 60 行；再加 1 次
// 主机查询。冷缓存共 10 次 DAO 调用、4503 行 monitor_samples + 1 行主机样本。
//
// 目标形状：
//   * 24h 摘要在 SQLite 里按 target 分组（COUNT / 成功数 / 平均延迟），只回 ≤3 行；
//   * 每目标最近 60 点取一次，最新点复用为 ok / latencyMs / lastCheck；
//   * 冷缓存 1 次摘要 + 3 次近期采样 + 1 次主机查询，总行数 ≤184；
//   * 后台汇总继续用 aggregate 计算 P50/P95（本任务不改其口径）。
//
// 本文件是源码级契约（无外部依赖），也是 TDD 的第一层 RED。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'monitor_lib.js');
const SOURCE = readFileSync(SOURCE_PATH, 'utf8');

/** 提取 `function name(...) { ... }` 的函数体，跳过字符串与注释里的花括号。 */
function extractFunctionBody(source, name) {
  const signature = `function ${name}(`;
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `function ${name} must exist in ${path.relative(REPO_ROOT, SOURCE_PATH)}`);

  let index = source.indexOf('{', start);
  assert.notEqual(index, -1, `function ${name} must have a body`);

  let depth = 0;
  let bodyStart = -1;
  let state = 'code';
  for (; index < source.length; index++) {
    const ch = source[index];
    const next = source[index + 1];
    if (state === 'line-comment') {
      if (ch === '\n') state = 'code';
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        index++;
      }
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      if (ch === '\\') {
        index++;
        continue;
      }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line-comment';
      index++;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block-comment';
      index++;
      continue;
    }
    if (ch === "'") {
      state = 'single';
      continue;
    }
    if (ch === '"') {
      state = 'double';
      continue;
    }
    if (ch === '`') {
      state = 'template';
      continue;
    }
    if (ch === '{') {
      depth++;
      if (depth === 1) bodyStart = index + 1;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0 && bodyStart !== -1) return source.slice(bodyStart, index);
    }
  }
  assert.fail(`function ${name} body is not balanced`);
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

const PUBLIC_STATUS = extractFunctionBody(SOURCE, 'getPublicStatus');
const BUILD = () => extractFunctionBody(SOURCE, 'buildPublicStatus');
const SUMMARY = () => extractFunctionBody(SOURCE, 'summarize24h');
const RECENT = () => extractFunctionBody(SOURCE, 'recentSamples');
const ADMIN_SUMMARY = extractFunctionBody(SOURCE, 'getAdminSummary');

test('24h 摘要在 SQLite 按 target 分组（COUNT / 成功数 / 平均延迟）', () => {
  const body = SUMMARY();
  assert.ok(body.includes('GROUP BY target'), 'summarize24h must group by target in SQLite');
  assert.ok(body.includes('COUNT(*)'), 'summarize24h must count samples in SQLite');
  assert.ok(body.includes('CASE WHEN ok'), 'summarize24h must count successful samples in SQLite');
  assert.ok(body.includes('AVG('), 'summarize24h must compute the average latency in SQLite');
  assert.equal(countOccurrences(body, 'newQuery('), 1, 'summarize24h must execute exactly one summary query');
  assert.equal(body.includes('findRecordsByFilter'), false, 'summarize24h must not collect raw sample rows in JS');
  assert.equal(body.includes('10080'), false, 'summarize24h must not page over sample rows');
});

test('公开路径每目标只取一次最近 60 点，并复用其中的最新点', () => {
  const recent = RECENT();
  assert.equal(countOccurrences(recent, 'findRecordsByFilter('), 1, 'recentSamples must execute exactly one query');
  assert.ok(recent.includes('latest'), 'recentSamples must expose the newest point for reuse');

  const build = BUILD();
  assert.equal(countOccurrences(build, 'summarize24h('), 1, 'public path must call summarize24h exactly once');
  assert.equal(countOccurrences(build, 'recentSamples('), 1, 'public path must call recentSamples exactly once per target');
  assert.equal(countOccurrences(build, 'publicHostSnapshot('), 1, 'public path must call publicHostSnapshot exactly once');
  assert.equal(build.includes('latestSample('), false, 'public path must not fetch the latest point separately');
  assert.equal(build.includes('aggregate('), false, 'public path must not run the 24h row-level aggregate');
});

test('公开 handler 走可注入的 DAO/缓存接缝，并保留 10s 缓存与 503 回退', () => {
  assert.ok(PUBLIC_STATUS.includes('buildPublicStatus($app.dao()'), 'getPublicStatus must delegate to buildPublicStatus with $app.dao()');
  assert.ok(PUBLIC_STATUS.includes('__monitorPublicCache'), 'getPublicStatus must keep the globalThis public cache');
  assert.ok(BUILD().includes('PUBLIC_CACHE_MS'), 'buildPublicStatus must keep the 10s cache window');
  assert.ok(PUBLIC_STATUS.includes('MONITOR_UNAVAILABLE'), 'getPublicStatus must keep the 503 fallback');
  assert.equal(countOccurrences(PUBLIC_STATUS, '$app.dao()'), 1, 'the public path may touch $app.dao() only in the handler seam');
});

test('热缓存不访问数据库：缓存判断必须在摘要查询之前', () => {
  const body = BUILD();
  const cacheAt = body.indexOf('cache.payload');
  const queryAt = body.indexOf('summarize24h(');
  assert.notEqual(cacheAt, -1, 'buildPublicStatus must check cache.payload');
  assert.notEqual(queryAt, -1, 'buildPublicStatus must call summarize24h');
  assert.ok(cacheAt < queryAt, 'the cache hit branch must return before any DAO access');
});

test('后台汇总继续计算 P50/P95，公开路径不改变其口径', () => {
  assert.equal(countOccurrences(ADMIN_SUMMARY, 'aggregate('), 2, 'getAdminSummary must keep the 24h + 7d aggregates');
  assert.ok(ADMIN_SUMMARY.includes('h24:'), 'getAdminSummary must keep the 24h bucket');
  assert.ok(ADMIN_SUMMARY.includes('d7:'), 'getAdminSummary must keep the 7d bucket');
  assert.equal(ADMIN_SUMMARY.includes('summarize24h('), false, 'admin summary must not switch to the public 24h summary');

  const aggregate = extractFunctionBody(SOURCE, 'aggregate');
  assert.ok(aggregate.includes('p50Ms'), 'aggregate must keep computing P50');
  assert.ok(aggregate.includes('p95Ms'), 'aggregate must keep computing P95');
});

test('公开路径的模块导出保留，并暴露 buildPublicStatus 供隔离实例计数', () => {
  assert.match(SOURCE, /buildPublicStatus\s*:\s*buildPublicStatus/, 'module.exports must expose buildPublicStatus');
  assert.match(SOURCE, /getPublicStatus\s*:\s*getPublicStatus/, 'module.exports must keep getPublicStatus');
});
