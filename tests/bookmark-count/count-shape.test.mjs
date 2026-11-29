// B11（2026-11-28 后端可靠性与性能计划第 11 项）收藏计数查询形状契约。
//
// 缺陷（旧实现）：countBookmarks 用 findRecordsByFilter 按 500 条分页循环，
// 在收藏/取消收藏的**写事务内**执行 N 次查询；1 万条收藏时占用写事务约 48ms。
//
// 目标形状：调用方 txDao 上执行一条参数化聚合
//   SELECT COUNT(*) AS total FROM post_bookmarks WHERE post = {:post}
// 沿用 idx_post_bookmarks_unique (post, visitor_hash) 的 post 前缀。
//
// 本文件是源码级契约（无外部依赖），也是 TDD 的第一层 RED：
// 旧实现没有聚合 SQL、仍带分页循环、且未导出 countBookmarks。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SOURCE_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'post_actions_lib.js');
const SOURCE = readFileSync(SOURCE_PATH, 'utf8');

const REQUIRED_SQL = 'SELECT COUNT(*) AS total FROM post_bookmarks WHERE post = {:post}';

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

const BODY = extractFunctionBody(SOURCE, 'countBookmarks');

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

test('countBookmarks 使用调用方 txDao 执行参数化 COUNT 聚合', () => {
  assert.ok(
    BODY.includes(REQUIRED_SQL),
    'countBookmarks must contain the exact parameterized aggregate: ' + REQUIRED_SQL,
  );
  assert.ok(
    BODY.includes('txDao.db().newQuery('),
    'countBookmarks must execute the aggregate on the caller transaction (txDao.db())',
  );
  assert.ok(
    BODY.includes('.bind({ post: postId })'),
    'countBookmarks must bind post through {:post}, never interpolate it',
  );
  assert.equal(
    BODY.includes('$app.dao()'),
    false,
    'countBookmarks must not escape the caller transaction via $app.dao()',
  );
});

test('countBookmarks 每次计数只执行一条查询（无分页循环、无 findRecordsByFilter）', () => {
  assert.equal(
    countOccurrences(BODY, 'newQuery('),
    1,
    'countBookmarks must execute exactly one SQL query per count',
  );
  assert.equal(
    BODY.includes('findRecordsByFilter'),
    false,
    'countBookmarks must not fall back to record pagination',
  );
  assert.equal(BODY.includes('while ('), false, 'countBookmarks must not page over records');
  assert.equal(BODY.includes('while('), false, 'countBookmarks must not page over records');
  assert.equal(BODY.includes('perPage'), false, 'countBookmarks must not use perPage paging');
  assert.equal(BODY.includes('offset'), false, 'countBookmarks must not use offset paging');
});

test('countBookmarks 结果归一化为非负整数', () => {
  assert.ok(BODY.includes('Number('), 'countBookmarks must coerce the aggregate to a number');
  assert.ok(BODY.includes('Math.floor('), 'countBookmarks must return an integer count');
  assert.ok(BODY.includes('< 0'), 'countBookmarks must defend against a negative aggregate');
});

test('countBookmarks 暴露为模块导出，供隔离实例直接校验事务语义与计数耗时', () => {
  assert.match(
    SOURCE,
    /countBookmarks\s*:\s*countBookmarks/,
    'module.exports must expose countBookmarks for the isolated-PB contract tests',
  );
});

test('旧的分页实现不再出现在 countBookmarks 中（回归守卫）', () => {
  assert.equal(
    /post\s*=\s*\{:post\}'\s*,\s*'created'/.test(BODY),
    false,
    'countBookmarks must not keep the created-sorted pagination signature',
  );
  assert.equal(
    BODY.includes('total += rows.length'),
    false,
    'countBookmarks must not accumulate paged row counts',
  );
});
