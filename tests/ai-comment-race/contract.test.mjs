// A5 静态契约（不需要 PocketBase）：锁定“模型等待期间不持有写事务、写回前重读、
// 回复与父标记同事务、通知只由真正插入者入队一次”的源码结构。
//
// 真实行为由 ai-comment-race.test.mjs 在隔离 PB 0.22.48 上验证；本文件防止实现
// 退回“拿着旧 Record 直接 saveRecord”“在事务里调用模型”“先通知后落库”等形态。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WORKER_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'ai_comment_worker.js');
const ADMIN_PATH = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'ai_admin.js');

const workerSource = readFileSync(WORKER_PATH, 'utf8');
const adminSource = readFileSync(ADMIN_PATH, 'utf8');

/** 取两个函数定义之间的源码切片（含起点，不含终点）。 */
function section(source, from, to, label) {
  const start = source.indexOf(from);
  assert.ok(start >= 0, `ai_comment_worker.js 缺少 ${label || from}`);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `ai_comment_worker.js 缺少 ${label || to} 作为切片终点`);
  return source.slice(start, end);
}

function workerSection(from, to, label) {
  return section(workerSource, from, to, label);
}

test('模型调用与写回分离：processOneReply 的模型等待区间没有事务与写操作', () => {
  const span = workerSection('function processOneReply(', 'function commitReply(', 'commitReply');
  assert.match(span, /aiClient\.chat\(/, '单条回复必须通过 ai_client 调用模型');
  assert.doesNotMatch(span, /runInTransaction\(/, '模型等待区间不得开事务（否则长时间持有写锁）');
  assert.doesNotMatch(span, /saveRecord\(/, '模型等待区间不得写库');
  assert.match(span, /commitReply\(/, '模型返回后必须交给短事务写回');
  assert.match(span, /snapshotComment\(/, '调用模型前必须记录快照');
  assert.doesNotMatch(
    span,
    /comment\.set\('ai_replied'/,
    '不得在模型等待区间用旧 Record 直接改标记',
  );
});

test('写回前重读状态/正文/删除标记，变化即丢弃旧结果', () => {
  const span = workerSection('function commitReply(', 'function snapshotComment(', 'snapshotComment');
  assert.match(span, /runInTransaction\(/, '写回必须是短事务');
  assert.match(span, /findCommentIn\(txDao,/, '事务内必须通过事务 dao 重读父评论');
  assert.match(span, /sameAsSnapshot\(/, '必须与模型调用前的快照比较');
  assert.match(span, /deleted/, '必须比较删除标记');
  assert.match(span, /getBool\('ai_replied'\)/, '必须检查父标记');

  const snapshot = workerSection('function snapshotComment(', 'function sameAsSnapshot(', 'sameAsSnapshot');
  for (const field of ["'content'", "'status'", "'deleted'"]) {
    assert.ok(snapshot.includes(field), `快照必须记录 ${field}`);
  }

  const compare = workerSection('function sameAsSnapshot(', 'function hasAiChild(', 'hasAiChild');
  assert.match(compare, /snap\.content/, '必须比较正文');
  assert.match(compare, /snap\.status/, '必须比较审核状态');
  assert.match(compare, /snap\.deleted/, '必须比较删除标记');
});

test('回复创建与父评论 ai_replied 标记在同一事务内，并先查重', () => {
  const span = workerSection('function commitReply(', 'function snapshotComment(', 'snapshotComment');
  const dedupeIndex = span.indexOf('hasAiChild(');
  const createIndex = span.indexOf('createReply(');
  // 查重分支也会补父标记；这里取最后一次写入 —— 即“插入回复 + 写父标记”的路径。
  const markIndex = span.lastIndexOf("set('ai_replied'");
  assert.ok(dedupeIndex >= 0, '写回事务内必须查重：是否已有 AI 子评论');
  assert.ok(createIndex > dedupeIndex, '插入回复必须在查重之后');
  assert.ok(markIndex > createIndex, '父标记必须与回复同事务写入');
  assert.match(span, /txDao\.saveRecord\(current\)/, '父标记必须通过事务 dao 保存');
  assert.doesNotMatch(span, /saveRecord\(comment\)/, '不得保存模型调用前读到的旧 Record');
  assert.doesNotMatch(span, /createReply\(dao,/, '回复必须用事务 dao 创建');
});

test('审核判定同样先快照、事务外调用模型、事务内比对后写回', () => {
  const moderate = workerSection('function moderateOne(', 'function applyModeration(', 'applyModeration');
  assert.match(moderate, /aiModeration\.classify\(/, '审核必须走共享判定函数');
  assert.match(moderate, /snapshotComment\(/, '调用模型前必须记录快照');
  assert.match(moderate, /applyModeration\(/, '判定必须交给短事务写回');
  assert.doesNotMatch(moderate, /saveRecord\(/, '模型等待区间不得写库');
  assert.doesNotMatch(moderate, /runInTransaction\(/, '模型等待区间不得开事务');

  const apply = workerSection('function applyModeration(', 'function processReplies(', 'processReplies');
  assert.match(apply, /runInTransaction\(/, '审核写回必须是短事务');
  assert.match(apply, /findCommentIn\(txDao,/, '事务内必须通过事务 dao 重读评论');
  assert.match(apply, /sameAsSnapshot\(/, '必须与快照比较');
  assert.doesNotMatch(apply, /saveRecord\(comment\)/, '不得保存模型调用前读到的旧 Record');
  assert.match(apply, /txDao\.saveRecord\(current\)/, '必须保存事务内重读到的记录');
});

test('事务内重读走同一个按 id 读取的 helper（不是复用模型调用前的 Record）', () => {
  const reader = workerSection('function findCommentIn(', 'function isAutoMode(', 'isAutoMode');
  assert.match(reader, /findRecordById\('comments'/, 'findCommentIn 必须按 id 读 comments 表');
  assert.match(reader, /catch \(_\)/, '记录不存在时返回 null，而不是抛错中断事务');
});

test('跳过/失败标记也不写回过时父记录（失败分支带快照）', () => {
  const span = workerSection('function processOneReply(', 'function commitReply(', 'commitReply');
  assert.match(
    span,
    /failReply\(dao, comment, [^)]*snap\)/,
    '模型失败分支必须把快照传给 failReply，避免把失败原因写到人工已修改的记录上',
  );

  const mark = workerSection('function markHandled(', 'function failReply(', 'failReply');
  assert.match(mark, /runInTransaction\(/, '跳过标记必须在短事务内重读后写入');
  assert.match(mark, /findCommentIn\(txDao,/, '跳过标记必须重读当前记录');
  assert.match(mark, /deleted/, '已删除评论不得写入已处理标记');

  const fail = workerSection('function failReply(', 'function notifyReplyAuthor(', 'notifyReplyAuthor');
  assert.match(fail, /runInTransaction\(/, '失败标记必须在短事务内重读后写入');
  assert.match(fail, /findCommentIn\(txDao,/, '失败标记必须重读当前记录');
  assert.match(fail, /sameAsSnapshot\(/, '失败标记必须先比对快照');
});

test('通知只由真正插入回复的调用入队一次，且发生在提交之后', () => {
  const span = workerSection('function processOneReply(', 'function commitReply(', 'commitReply');
  const commitIndex = span.indexOf('commitReply(');
  const notifyIndex = span.indexOf('notifyReplyAuthor(');
  assert.ok(commitIndex >= 0 && notifyIndex > commitIndex, '通知必须在事务提交之后触发');
  assert.match(
    span,
    /committed\.outcome !== 'created'[\s\S]{0,40}return committed;/,
    '未真正插入回复时必须提前返回，不得触发通知',
  );
  const notify = workerSection('function notifyReplyAuthor(', 'module.exports', 'module.exports');
  assert.match(notify, /comment_reply:'\s*\+\s*reply\.id/, '通知必须复用 reply+父评论的去重键');
  assert.match(notify, /findRecordById\('comments'/, '组装通知前必须重读父评论');
});

test('ai_admin 手动入口：显式重试标记 + 响应前重读真实状态', () => {
  assert.match(
    adminSource,
    /processOneReply\([\s\S]{0,200}\{\s*force:\s*true\s*\}/,
    '手动回复入口必须以 force 语义调用 worker（保留显式重试能力）',
  );
  const replyStart = adminSource.indexOf('function replyComment(');
  const replyEnd = adminSource.indexOf('function', replyStart + 10);
  const replyBody = adminSource.slice(replyStart, replyEnd);
  assert.match(replyBody, /loadCommentOr404\(/, '响应前必须重新读取评论，避免返回旧快照的 status/ai_*');

  const moderateStart = adminSource.indexOf('function moderateComment(');
  const moderateEnd = adminSource.indexOf('function replyComment(');
  const moderateBody = adminSource.slice(moderateStart, moderateEnd);
  assert.match(moderateBody, /loadCommentOr404\(/, '审核响应前必须重新读取评论');
});

test('改动文件通过 node --check 语法门禁', () => {
  for (const file of [WORKER_PATH, ADMIN_PATH]) {
    assert.ok(existsSync(file), `缺少文件: ${path.relative(REPO_ROOT, file)}`);
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 20000 });
    assert.equal(
      result.status,
      0,
      `node --check 失败: ${path.relative(REPO_ROOT, file)}\n${result.stderr || result.stdout || ''}`,
    );
  }
});
