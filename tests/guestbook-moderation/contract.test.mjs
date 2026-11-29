// B9 静态契约（不启动 PocketBase）：字段归属与前端共享创建结果的代码边界。
//
// 真实落库/审核行为由同目录 guestbook-moderation.test.mjs 在 PB 0.22.48 上覆盖；
// 这里只固定「谁写字段、谁不写字段」的源码事实，防止后续重构把职责挪回客户端。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

describe('B9 留言审核字段契约', () => {
  test('创建钩子由服务端初始化 ai_moderated / ai_verdict / ai_reason', () => {
    const hook = read('pb_hooks/validate_guestbook.pb.js');
    assert.match(hook, /e\.record\.set\('ai_moderated',\s*false\)/);
    assert.match(hook, /e\.record\.set\('ai_verdict',\s*''\)/);
    assert.match(hook, /e\.record\.set\('ai_reason',\s*''\)/);
    assert.match(hook, /e\.record\.set\('status',\s*isAdmin\s*\?\s*'show'\s*:\s*'pending'\)/);
  });

  test('管理员审核入口从真实 AI 结论写回 ai_* 与 status', () => {
    const aiAdmin = read('pb_hooks/lib/ai_admin.js');
    assert.match(aiAdmin, /message\.set\('ai_verdict',\s*String\(outcome\.verdict/);
    assert.match(aiAdmin, /message\.set\('ai_reason',\s*String\(outcome\.reason/);
    assert.match(aiAdmin, /message\.set\('ai_moderated',\s*true\)/);
    assert.match(aiAdmin, /message\.set\('status',\s*GUESTBOOK_STATUS_HIDDEN\)/);
    assert.match(aiAdmin, /message\.set\('status',\s*GUESTBOOK_STATUS_VISIBLE\)/);
    const moderate = aiAdmin.slice(aiAdmin.indexOf('function moderateGuestbook'));
    assert.match(moderate, /verdict:\s*outcome\.verdict/);
    assert.match(moderate, /reason:\s*String\(outcome\.reason/);
    assert.match(moderate, /status:\s*applied\.status/);
  });

  test('useGuestbook 返回创建记录，且创建路径不自行刷新列表', () => {
    const hook = read('astro/src/hooks/domains/useGuestbook.ts');
    assert.match(hook, /postMessage:\s*\(data: \{ nickname: string; content: string \}\) => Promise<GuestbookMessage \| null>/);
    const postBody = hook.slice(hook.indexOf('const postMessage'), hook.indexOf('\n  return {\n    messages'));
    assert.match(postBody, /mapMessage\(record as GuestbookRecord\)/);
    assert.doesNotMatch(postBody, /fetchMessages/);
    assert.doesNotMatch(postBody, /getList\(/);
  });

  test('pending 文案由表单按创建记录的真实 status 决定', () => {
    const form = read('astro/src/components/guestbook/GuestbookForm.tsx');
    assert.match(form, /已提交，等待审核/);
    assert.match(form, /created\.status === 'show'/);
    assert.match(form, /onSubmit/);
  });

  test('GuestbookBoard 只在 status=show 时刷新第一页一次', () => {
    const board = read('astro/src/components/guestbook/GuestbookBoard.tsx');
    const submit = board.slice(board.indexOf('const handleSubmit'), board.indexOf('const hasMessages'));
    assert.match(submit, /created\.status === 'show'/);
    assert.match(submit, /fetchMessages\(1, PER_PAGE\)/);
    assert.equal((submit.match(/fetchMessages\(/g) || []).length, 1, '提交路径只能发起一次刷新');
    assert.match(board, /<GuestbookForm onSubmit=\{handleSubmit\} \/>/);
  });
});
