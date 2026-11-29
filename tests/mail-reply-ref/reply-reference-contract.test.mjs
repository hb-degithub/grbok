// B8（计划第 66-70 行）父评论引用的快速契约测试：不需要 PocketBase 实例。
//
// 覆盖：
//   * mail_outbox 队列字段 500 长度契约与 Unicode 安全截断（ASCII / emoji）；
//   * 渲染色 comment_reply 模板时，超长父评论引用也不会把 emoji 切成孤立代理项；
//   * ai_comment_worker.notifyReplyAuthor 的稳定状态（parent_missing / duplicate /
//     limited / enqueue_error / queued），不再用 true/false 混淆“已通知”与“未通知”；
//   * 三条组装路径（人工创建、AI 草稿批准、全自动回复）在入队前都走 clipText。
//
// 运行：node --test tests/mail-reply-ref/reply-reference-contract.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { REPO_ROOT } from './harness.mjs';

const require = createRequire(import.meta.url);
const OUTBOX_FILE = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'mail_outbox.js');
const WORKER_FILE = path.join(REPO_ROOT, 'pb_hooks', 'lib', 'ai_comment_worker.js');
const SEND_FILE = path.join(REPO_ROOT, 'pb_hooks', 'send_email_comment.pb.js');

const outbox = require(OUTBOX_FILE);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

function fakeRecord(variables) {
  return {
    getString(field) {
      if (field === 'template_key') return 'comment_reply';
      if (field === 'variables_json') return JSON.stringify(variables);
      return '';
    },
    get() {
      return variables;
    },
  };
}

test('队列长度契约：clipText 导出，500 上限，ASCII 与 emoji 都不超限、不切断代理对', () => {
  assert.equal(typeof outbox.clipText, 'function', 'mail_outbox must export clipText for all three reply paths');
  assert.equal(outbox.PARENT_REFERENCE_MAX, 500, 'parent reference cap must equal the 500 queue field limit');

  // 短文本原样保留（不额外加省略号）。
  assert.equal(outbox.clipText('short parent', 500), 'short parent');
  // 正好 500：原样保留。
  const exactly = 'a'.repeat(500);
  assert.equal(outbox.clipText(exactly, 500), exactly);
  // 501：截到 499 + 省略号 = 500。
  const clipped = outbox.clipText('a'.repeat(501), 500);
  assert.equal(clipped.length, 500, `501 chars must clip to 500, got ${clipped.length}`);
  assert.ok(clipped.endsWith('\u2026'), 'clipped reference must end with an ellipsis');
  assert.equal(clipped.slice(0, 499), 'a'.repeat(499));

  // emoji：按码点截断，绝不留下孤立代理项，且 JS 长度（队列校验口径）≤ 500。
  const emoji = outbox.clipText('\u{1F600}'.repeat(600), 500);
  assert.ok(emoji.length <= 500, `emoji reference must stay within 500 code units, got ${emoji.length}`);
  assert.ok(!LONE_SURROGATE.test(emoji), 'emoji reference must not contain a lone surrogate');
  assert.ok(emoji.endsWith('\u2026'), 'emoji reference must end with an ellipsis');
  const emojis = countOccurrences(emoji, '\u{1F600}');
  assert.equal(emoji.length, emojis * 2 + 1, 'every emoji must remain a full surrogate pair');
  assert.equal(emojis, 249, `expected 249 whole emoji inside 499 code units, got ${emojis}`);

  // 恰好 500 个 UTF-16 单元的 emoji 串（250 个）无需截断。
  const exactEmoji = '\u{1F600}'.repeat(250);
  assert.equal(outbox.clipText(exactEmoji, 500), exactEmoji);
});

test('comment_reply 渲染：超长 emoji 父评论引用被安全裁剪，正文与链接保持不变', () => {
  const parentContent = '\u{1F600}'.repeat(600);
  const rendered = outbox._render(fakeRecord({
    postTitle: 'B8 render contract',
    commenter: 'B8 Reply',
    content: 'child content',
    postUrl: 'https://example.test/posts/b8',
    parentCommenter: 'B8 Parent',
    parentContent: parentContent,
  }));
  assert.ok(rendered.html.indexOf('child content') !== -1, 'child content must still be rendered');
  assert.ok(rendered.html.indexOf('https://example.test/posts/b8') !== -1, 'post link must still be rendered');
  assert.ok(countOccurrences(rendered.html, '\u{1F600}') < 600, 'render must not emit the whole oversized parent comment');
  assert.ok(!LONE_SURROGATE.test(rendered.html), 'rendered HTML must not contain lone surrogates');
  assert.ok(!LONE_SURROGATE.test(rendered.text), 'rendered text must not contain lone surrogates');
  assert.ok(rendered.html.indexOf('\u2026') !== -1, 'rendered HTML must mark the clipped excerpt');
});

test('notifyReplyAuthor 返回稳定状态：父缺失 / duplicate / limited / 队列异常 / queued 可区分', () => {
  const worker = require(WORKER_FILE);
  const notify = worker._internal.notifyReplyAuthor;
  assert.equal(typeof notify, 'function');

  // worker 懒加载 mail_outbox；测试进程里用桩替换，避免依赖真实 DAO/schema。
  const outboxPath = require.resolve(OUTBOX_FILE);
  const original = require.cache[outboxPath];
  const outcomes = {
    queued: { queued: true, status: 'queued', outboxId: 'out-1' },
    duplicate: { queued: false, status: 'duplicate', outboxId: 'out-1' },
    limited: { queued: false, status: 'limited', limited: true, retryAfterSeconds: 30 },
  };
  require.cache[outboxPath] = {
    id: outboxPath,
    filename: outboxPath,
    loaded: true,
    exports: {
      PARENT_REFERENCE_MAX: 500,
      clipText: (value) => String(value || ''),
      enqueue: () => outcomes.__current,
    },
  };

  const parentComment = {
    id: 'cmt-parent',
    getString(field) {
      if (field === 'author_user') return 'user-parent';
      if (field === 'author_name') return 'B8 Parent';
      if (field === 'content') return 'parent content';
      return '';
    },
    getBool() { return true; },
  };
  const parentUser = {
    getString(field) { return field === 'email' ? 'parent@example.test' : ''; },
    getBool() { return true; },
  };
  const reply = {
    id: 'cmt-reply',
    getString(field) {
      if (field === 'author_name') return 'B8 AI';
      if (field === 'author_email') return '';
      if (field === 'content') return 'reply content';
      return '';
    },
  };
  const post = {
    id: 'post-1',
    getString(field) {
      if (field === 'slug') return 'b8';
      if (field === 'title') return 'B8';
      return '';
    },
  };

  function daoFor({ missingComments = false, runInTransaction }) {
    return {
      findRecordById(collection) {
        if (missingComments && collection === 'comments') throw new Error('sql: no rows in result set');
        if (collection === 'comments') return parentComment;
        if (collection === 'users') return parentUser;
        throw new Error('unexpected collection ' + collection);
      },
      runInTransaction(fn) {
        return runInTransaction(fn);
      },
    };
  }

  // notifyReplyAuthor 组装 postUrl 时会读 PocketBase 全局；单元测试里用固定值兜底。
  const previousOs = globalThis.$os;
  const previousApp = globalThis.$app;
  globalThis.$os = { getenv: () => '' };
  globalThis.$app = { settings: () => ({ meta: { appUrl: 'https://fixture.invalid' } }) };

  try {
    const missingParent = daoFor({ missingComments: true, runInTransaction: (fn) => fn({}) });
    assert.equal(
      notify(missingParent, parentComment, reply, post),
      'parent_missing',
      'a deleted parent record must be reported as parent_missing, not as a generic enqueue failure or success',
    );

    const failedEnqueue = daoFor({ runInTransaction: () => { throw new Error('database is locked'); } });
    assert.equal(
      notify(failedEnqueue, parentComment, reply, post),
      'enqueue_error',
      'an enqueue exception must not be reported as success',
    );

    for (const status of ['queued', 'duplicate', 'limited']) {
      outcomes.__current = outcomes[status];
      const dao = daoFor({ runInTransaction: (fn) => fn({}) });
      assert.equal(
        notify(dao, parentComment, reply, post),
        status,
        `enqueue result status "${status}" must be reported verbatim`,
      );
    }
  } finally {
    if (previousOs === undefined) delete globalThis.$os;
    else globalThis.$os = previousOs;
    if (previousApp === undefined) delete globalThis.$app;
    else globalThis.$app = previousApp;
    if (original) require.cache[outboxPath] = original;
    else delete require.cache[outboxPath];
    delete require.cache[require.resolve(WORKER_FILE)];
  }
});

test('三条组装路径在入队前生成 ≤500 的父评论引用，且区分父缺失/入队异常', () => {
  const sendSource = readFileSync(SEND_FILE, 'utf8');
  const workerSource = readFileSync(WORKER_FILE, 'utf8');

  // 人工创建 + AI 草稿批准（同一个 hook 文件的两个处理器）都必须先裁剪。
  assert.ok(
    countOccurrences(sendSource, 'clipText(') >= 2,
    'both manual reply and approved-AI-draft paths must clip the parent content before enqueue',
  );
  assert.ok(
    countOccurrences(sendSource, 'result=parent_missing') >= 2,
    'both hook handlers must log parent_missing separately',
  );
  assert.ok(
    countOccurrences(sendSource, 'result=enqueue_error') >= 2,
    'both hook handlers must log enqueue_error separately',
  );
  assert.ok(
    !/parentContent:\s*parentComment\.getString\('content'\)/.test(sendSource),
    'raw parent comment content must not be enqueued directly',
  );

  // 全自动回复路径同样裁剪，并把入队状态回报给调用方。
  assert.ok(
    /parentContent:\s*[A-Za-z]+\.clipText\(/.test(workerSource),
    'full-auto reply path must clip the parent content through mail_outbox.clipText',
  );
  assert.ok(workerSource.indexOf("notify: notifyStatus") !== -1, 'processOneReply must expose the notification status');
  assert.ok(workerSource.indexOf('parent_missing') !== -1, 'worker notification must distinguish a missing parent');
  assert.ok(workerSource.indexOf('enqueue_error') !== -1, 'worker notification must distinguish enqueue errors');
});
