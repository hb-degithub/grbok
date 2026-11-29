// B7 静态契约：发码事务边界与三态返回。
//
// 与 comment-verification-outbox.test.mjs（真实 PB 集成）互补：这里在不启动
// PocketBase 的前提下守住源码结构——旧码替换、新码保存、outbox 入队必须共用
// 同一个 runInTransaction 的 txDao；只有 enqueue 返回 queued 才构造成功返回；
// 日志字面量只允许 status/count。
//
// 运行：node --test tests/mail-local/comment_verification_transaction_contract.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const VERIFICATION = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'comment_verification.js');
const OUTBOX = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'mail_outbox.js');

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `missing ${signature}`);
  const open = source.indexOf('{', start + signature.length);
  assert.ok(open !== -1, `missing body for ${signature}`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '{') depth += 1;
    if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error(`unbalanced braces after ${signature}`);
}

test('旧码替换、新码保存与 mail_outbox 入队共用同一个事务', () => {
  const source = readFileSync(VERIFICATION, 'utf8');
  const send = functionBody(source, 'function sendVerificationCode(');

  const transaction = functionBody(send, 'runInTransaction(function (txDao)');
  assert.ok(
    transaction.indexOf('txDao.deleteRecord(') !== -1,
    'old verification codes must be deleted through the transaction dao',
  );
  assert.ok(
    transaction.indexOf('txDao.saveRecord(') !== -1,
    'the new verification code must be saved through the transaction dao',
  );
  assert.ok(
    /mailOutbox\.enqueue\(txDao|mail_outbox\.js'\)\.enqueue\(txDao/.test(transaction),
    'mail_outbox.enqueue must run inside the same transaction with its txDao',
  );
  assert.equal(
    (send.match(/runInTransaction\(/g) || []).length,
    1,
    'sendVerificationCode must use exactly one write transaction',
  );
  assert.equal(
    send.indexOf('$app.dao().saveRecord('),
    -1,
    'no verification code may be saved outside the transaction',
  );
  assert.equal(
    send.indexOf('$app.dao().deleteRecord('),
    -1,
    'no verification code may be deleted outside the transaction',
  );
});

test('只有确认 queued 才返回成功与到期时间；limited / 异常分支可区分', () => {
  const source = readFileSync(VERIFICATION, 'utf8');
  const send = functionBody(source, 'function sendVerificationCode(');

  assert.ok(
    /result\.queued !== true|!result\.queued/.test(send),
    'sendVerificationCode must branch on the enqueue confirmation instead of trusting success',
  );
  const successIndex = send.indexOf("status: 'queued'");
  const guardIndex = send.search(/result\.queued !== true|!result\.queued/);
  assert.ok(successIndex !== -1, 'queued status must be part of the success payload');
  assert.ok(
    guardIndex !== -1 && guardIndex < successIndex,
    'the queued success payload must be constructed after (and guarded by) the enqueue confirmation',
  );
  assert.ok(
    send.indexOf('VERIFICATION_RATE_LIMITED') !== -1,
    'limited enqueue results must map to VERIFICATION_RATE_LIMITED',
  );
  assert.ok(
    send.indexOf('VERIFICATION_MAIL_FAILED') !== -1,
    'enqueue exceptions must map to VERIFICATION_MAIL_FAILED',
  );

  const outbox = readFileSync(OUTBOX, 'utf8');
  for (const status of ['queued', 'limited', 'duplicate']) {
    assert.ok(
      outbox.indexOf(`status: '${status}'`) !== -1,
      `mail_outbox.enqueue result must expose status "${status}"`,
    );
  }
});

test('发码日志只记录状态与计数', () => {
  const source = readFileSync(VERIFICATION, 'utf8');
  const lines = source.split(/\r?\n/).filter((line) => line.indexOf('[comment-verification]') !== -1);
  assert.ok(lines.length > 0, 'expected [comment-verification] log lines');
  for (const line of lines) {
    const trimmed = line.trim();
    assert.match(
      trimmed,
      /^console\.(log|warn|error)\('\[comment-verification\] operation=send status=[a-z_]+ count=\d+'\);$/,
      `log line must only carry status and count: ${trimmed}`,
    );
  }
});
