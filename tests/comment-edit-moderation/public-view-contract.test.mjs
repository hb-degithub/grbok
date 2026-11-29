// A4 复审修正契约：公开评论视图必须要求父评论仍可见。
//
// 背景：非可信作者编辑已批准评论后，父评论退回 pending，但已批准的 AI/人工
// 子回复仍是 approved；旧视图只过滤自身状态，子回复会变成“可见孤儿回复”。
// 本测试不启动 PocketBase，只固定迁移层的可见性条件与回滚定义。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const migrationPath = path.join(
  ROOT,
  'pb_migrations/20261129163000_public_comments_require_visible_parent.pb.js',
);

describe('A4 公开评论视图契约', () => {
  test('新增迁移存在且未被改写成修改旧迁移', () => {
    const source = readFileSync(migrationPath, 'utf8');
    assert.match(source, /migrate\(\(db\) => \{/);
    // 视图定义必须包含父评论可见条件，而不是只过滤自身 status/deleted。
    assert.match(source, /comments\.parent_id = ""/);
    assert.match(source, /comments\.parent_id IS NULL/);
    assert.match(source, /EXISTS \(/);
    assert.match(source, /parent\.status = "approved"/);
    assert.match(source, /parent\.deleted = false/);
    assert.match(source, /WHERE parent\.id = comments\.parent_id/);
  });

  test('down 迁移恢复“只过滤自身状态”的上一版视图（可回滚）', () => {
    const source = readFileSync(migrationPath, 'utf8');
    const down = source.slice(source.indexOf('}, (db) => {'));
    assert.match(down, /WHERE comments\.status = "approved" AND comments\.deleted = false`/);
    assert.doesNotMatch(down, /EXISTS \(/);
  });

  test('保留原有列集合，避免视图契约变化影响读取方', () => {
    const source = readFileSync(migrationPath, 'utf8');
    for (const column of [
      'comments.id',
      'comments.post_id',
      'comments.author_name',
      'comments.content',
      'comments.parent_id',
      'comments.status',
      'comments.created',
      'comments.updated',
      'comments.likes',
      'comments.edited',
      'comments.edited_at',
      'comments.deleted',
      'comments.is_ai',
      'users.level as author_level',
    ]) {
      assert.ok(source.includes(column), `视图缺少列 ${column}`);
    }
  });
});
