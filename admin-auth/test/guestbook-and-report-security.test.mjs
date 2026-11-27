import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

test('F22/F25: guestbook_messages 与 comment_reports 收紧 createRule、支持 pending 状态且带真实 down 回滚', () => {
  const migPath = path.join(ROOT, 'pb_migrations/20261127100000_harden_guestbook_and_comment_reports_rules.pb.js');
  assert.ok(fs.existsSync(migPath), '缺少迁移文件 20261127100000_harden_guestbook_and_comment_reports_rules.pb.js');
  const mig = fs.readFileSync(migPath, 'utf8');
  assert.match(mig, /guestbook_messages/);
  assert.match(mig, /comment_reports/);
  assert.match(mig, /@request\.auth\.id != ""/);
  assert.match(mig, /'pending'/);
  assert.match(mig, /values = \['show', 'hidden', 'pending'\]/);
  // 必须提供真实 down 回滚
  assert.match(mig, /messages\.createRule = ''/);
  assert.match(mig, /reports\.createRule = ''/);
});

test('F25/F39: validate_guestbook.pb.js 强制默认 pending 并使用不动点 HTML 清洗', () => {
  const gbHook = fs.readFileSync(path.join(ROOT, 'pb_hooks/validate_guestbook.pb.js'), 'utf8');
  assert.match(gbHook, /text_sanitize\.js/);
  assert.match(gbHook, /stripHtmlToFixedPoint/);
  assert.match(gbHook, /e\.record\.set\('status',\s*isAdmin\s*\?\s*'show'\s*:\s*'pending'\)/);
  assert.doesNotMatch(gbHook, /e\.record\.set\('status',\s*'show'\);/);
});

test('F22/F39: validate_comment_report.pb.js 校验目标评论存在未删除并清洗举报理由', () => {
  const reportHook = fs.readFileSync(path.join(ROOT, 'pb_hooks/validate_comment_report.pb.js'), 'utf8');
  assert.match(reportHook, /text_sanitize\.js/);
  assert.match(reportHook, /findRecordById\('comments',\s*commentId\)/);
  assert.match(reportHook, /目标评论不存在或不可举报/);
});

test('F22/F39: validate_comment.pb.js 使用不动点清洗并在登录态强绑定 author_email', () => {
  const commentHook = fs.readFileSync(path.join(ROOT, 'pb_hooks/validate_comment.pb.js'), 'utf8');
  assert.match(commentHook, /text_sanitize\.js/);
  assert.match(commentHook, /stripHtmlToFixedPoint/);
  assert.match(commentHook, /authedEmail/);
});

test('F25: useGuestbook.ts 前端提交不再硬编码 status: show', () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, 'astro/src/hooks/domains/useGuestbook.ts'), 'utf8');
  assert.doesNotMatch(hookSrc, /status:\s*['"]show['"]/);
});
