// A3 静态契约：评论深度上限只能有一个来源，validate_comment 与 ai_comment_worker
// 必须共用同一父链解析实现，且第 6 层/父评论拒绝使用稳定错误码。
//
// 该文件不需要 PocketBase：它锁定“同一口径”的源码结构，真实行为由
// comment-depth.test.mjs 在隔离 PB 0.22.48 上验证。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WORKER_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'ai_comment_worker.js');
const VALIDATE_PATH = path.join(REPO_ROOT, 'pb_hooks', 'validate_comment.pb.js');

const workerSource = readFileSync(WORKER_PATH, 'utf8');
const validateSource = readFileSync(VALIDATE_PATH, 'utf8');

test('深度上限只有一个来源：ai_comment_worker MAX_NESTING_DEPTH = 5', () => {
  const workerDefs = [...workerSource.matchAll(/MAX_NESTING_DEPTH\s*=\s*(\d+)/g)];
  assert.equal(workerDefs.length, 1, 'worker 必须只定义一次 MAX_NESTING_DEPTH');
  assert.equal(workerDefs[0][1], '5', '深度上限必须为 5 层');

  const validateDefs = [...validateSource.matchAll(/MAX_NESTING_DEPTH\s*=\s*\d+/g)];
  assert.equal(validateDefs.length, 0, 'validate_comment 不得再定义第二份深度常量');
  assert.equal(
    validateSource.includes('评论嵌套深度不能超过5层'),
    false,
    '拒绝信息不得硬编码 5，应由共享常量拼接，避免上限调整后文案失真',
  );
});

test('validate_comment 通过 require 共享 worker 的父链解析', () => {
  assert.match(
    validateSource,
    /require\(__hooks \+ '\/lib\/ai_comment_worker\.js'\)/,
    'validate_comment 必须加载 ai_comment_worker.js（共享父链解析）',
  );
  assert.match(validateSource, /resolveCommentThread\s*\(/, 'validate_comment 必须调用 resolveCommentThread');
  assert.match(validateSource, /MAX_NESTING_DEPTH/, 'validate_comment 必须引用共享深度上限');
});

test('worker 导出共享解析器与深度常量', () => {
  assert.match(workerSource, /function resolveCommentThread\s*\(/, 'worker 必须实现 resolveCommentThread');
  assert.match(
    workerSource,
    /module\.exports\s*=\s*\{[\s\S]*resolveCommentThread/,
    'resolveCommentThread 必须导出',
  );
  assert.match(
    workerSource,
    /module\.exports\s*=\s*\{[\s\S]*MAX_NESTING_DEPTH/,
    'MAX_NESTING_DEPTH 必须导出，供 validate_comment 引用',
  );
});

test('worker 不再维护第二套父链扫描上限', () => {
  const defs = [...workerSource.matchAll(/MAX_ANCESTOR_SCAN\s*=\s*([^;\n]+);/g)];
  assert.ok(defs.length <= 1, 'MAX_ANCESTOR_SCAN 不应重复定义');
  for (const def of defs) {
    assert.match(
      def[1].trim(),
      /^MAX_NESTING_DEPTH$/,
      `MAX_ANCESTOR_SCAN 只能派生自 MAX_NESTING_DEPTH，实际: ${def[1].trim()}`,
    );
  }
});

test('第 6 层与父评论拒绝使用稳定错误码', () => {
  const codes = [
    'COMMENT_DEPTH_LIMIT',
    'COMMENT_PARENT_NOT_FOUND',
    'COMMENT_PARENT_CROSS_POST',
    'COMMENT_PARENT_NOT_APPROVED',
    'COMMENT_PARENT_DELETED',
    'COMMENT_PARENT_SPAM',
    'COMMENT_PARENT_CYCLE',
  ];
  for (const code of codes) {
    assert.ok(validateSource.includes(code), `validate_comment 缺少稳定错误码 ${code}`);
  }
});

test('worker 的深度与循环跳过原因稳定', () => {
  assert.match(workerSource, /'depth-limit'/, 'worker 必须保留 depth-limit 跳过原因');
  assert.match(workerSource, /'cycle'/, 'worker 必须对循环 parent_id 给出 cycle 跳过原因');
});

test('改动文件通过 node --check 语法门禁', () => {
  for (const file of [WORKER_PATH, VALIDATE_PATH]) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
    assert.equal(
      result.status,
      0,
      `node --check 失败: ${path.relative(REPO_ROOT, file)}\n${result.stderr || result.stdout || ''}`,
    );
  }
});
