// A4 静态契约：编辑复审必须复用创建入口的清洗/长度/垃圾内容/禁词/审核策略，
// 并且正文、状态、AI 字段在同一事务内更新。
//
// 该文件不需要 PocketBase：它锁定“同一策略来源”和编辑事务的源码结构，
// 真实行为由 comment-edit-moderation.test.mjs 在隔离 PB 0.22.48 上验证。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MODERATION_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'comment_moderation.js');
const VALIDATE_PATH = path.join(REPO_ROOT, 'pb_hooks', 'validate_comment.pb.js');
const ACTIONS_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'comment_actions_lib.js');

const moderationSource = existsSync(MODERATION_PATH) ? readFileSync(MODERATION_PATH, 'utf8') : '';
const validateSource = readFileSync(VALIDATE_PATH, 'utf8');
const actionsSource = readFileSync(ACTIONS_PATH, 'utf8');

function editCommentSource() {
  const start = actionsSource.indexOf('function editComment(');
  const end = actionsSource.indexOf('function deleteComment(');
  assert.ok(start >= 0 && end > start, 'comment_actions_lib.js 必须包含 editComment');
  return actionsSource.slice(start, end);
}

test('评论审核策略只有一个来源：comment_moderation.js', () => {
  assert.ok(moderationSource, '缺少 pb_hooks/lib/comment_moderation.js（共享审核策略模块）');
  assert.match(moderationSource, /MAX_CONTENT_LENGTH\s*=\s*2000/, '内容长度上限必须集中定义');
  assert.match(moderationSource, /TRUSTED_LEVEL\s*=\s*3/, '可信作者等级（Lv3+）必须集中定义');
  for (const name of [
    'sanitizeContent',
    'hasSpamPattern',
    'firstBannedWord',
    'readModerationPolicy',
    'requiresReview',
    'statusAfterContentChange',
    'resolveTrustedLevel',
    'hasAiReplyChild',
  ]) {
    assert.match(
      moderationSource,
      new RegExp('module\\.exports\\s*=\\s*\\{[\\s\\S]*' + name),
      `共享模块必须导出 ${name}`,
    );
  }
});

test('validate_comment 复用共享策略，不再保留第二套清洗/垃圾/禁词/审核判断', () => {
  assert.match(
    validateSource,
    /require\(__hooks \+ '\/lib\/comment_moderation\.js'\)/,
    'validate_comment 必须加载共享审核模块',
  );
  assert.match(validateSource, /moderation\.requiresReview\(/, '创建入口必须调用共享审核策略');
  assert.match(validateSource, /moderation\.firstBannedWord\(/, '创建入口必须调用共享违禁词判断');
  assert.doesNotMatch(validateSource, /\\1\{24,\}/, '创建入口不得残留第二份垃圾内容正则');
  assert.doesNotMatch(
    validateSource,
    /const\s+hasSpamPattern\s*=\s*\(content\)\s*=>/,
    '创建入口不得保留本地 hasSpamPattern 实现',
  );
  assert.doesNotMatch(validateSource, /bannedWords\[wi\]/, '创建入口不得保留本地违禁词循环');
});

test('编辑入口在同一事务内更新正文、状态与 AI 字段', () => {
  const source = editCommentSource();
  assert.match(source, /runInTransaction\(/, '编辑必须使用事务');
  assert.match(source, /txDao\.saveRecord\(/, '事务内必须通过 txDao 保存');
  assert.doesNotMatch(source, /\$app\.dao\(\)\.saveRecord\(/, '编辑正文不得绕过事务直接保存');
  for (const field of ['ai_moderated', 'ai_verdict', 'ai_reason', 'ai_replied']) {
    assert.ok(source.includes(`'${field}'`), `编辑必须在同一事务更新 ${field}`);
  }
  assert.match(source, /statusAfterContentChange\(/, '编辑必须通过共享策略决定审核状态');
  assert.match(source, /hasAiReplyChild\(/, '编辑必须检查既有 AI 子评论，防止重复回复');
  assert.match(source, /resolveTrustedLevel\(/, '编辑必须复用可信作者策略');
});

test('已删除评论拒绝编辑，垃圾状态不得自动公开', () => {
  const source = editCommentSource();
  assert.match(source, /COMMENT_EDIT_DELETED/, '已删除评论必须返回稳定错误码');
  assert.match(moderationSource, /status\s*===\s*'spam'[\s\S]{0,80}return 'spam'/, '垃圾状态必须保持垃圾');
  assert.match(moderationSource, /return\s+'pending';/, '未知状态必须 fail closed 为 pending');
});

test('内容长度上限只有一处来源（创建与编辑共用）', () => {
  assert.doesNotMatch(validateSource, />\s*2000\b/, 'validate_comment 不得硬编码 2000');
  assert.doesNotMatch(actionsSource, />\s*2000\b/, 'comment_actions_lib 不得硬编码 2000');
  assert.match(validateSource, /MAX_CONTENT_LENGTH/, '创建入口必须引用共享长度上限');
  assert.match(editCommentSource(), /MAX_CONTENT_LENGTH/, '编辑入口必须引用共享长度上限');
});

test('改动文件通过 node --check 语法门禁', () => {
  const files = [MODERATION_PATH, VALIDATE_PATH, ACTIONS_PATH].filter((file) => existsSync(file));
  assert.equal(files.length, 3, '三个改动文件都必须存在');
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
    assert.equal(
      result.status,
      0,
      `node --check 失败: ${path.relative(REPO_ROOT, file)}\n${result.stderr || result.stdout || ''}`,
    );
  }
});
