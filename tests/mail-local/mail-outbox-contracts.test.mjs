// 真实 PocketBase 0.22.48 契约测试：
// 1) 20261202010000_extend_comment_mail_outbox + 20261202090000_confirm_retention_delivery 迁移回填；
// 2) mail_outbox 投递确认联动 account_retention.confirmReminderDelivery（含空 cleanup_eligible_at 防御）；
// 3) comment_report 举报入队、渲染、网关负载与 admin-auth validateMailPayload 契约一致；
// 4) leaseBatch 为 comment_verification 保留优先名额。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, resolvePbBinary } from './harness.mjs';
import { validateMailPayload } from '../../admin-auth/src/mail/validation.mjs';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function bootOnce(binary, port, { dataDir, migDir, hooksDir, env }) {
  const child = spawn(binary, ['serve', '--http', `127.0.0.1:${port}`, '--dir', dataDir, '--migrationsDir', migDir, '--hooksDir', hooksDir], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) break;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) {
          child.kill('SIGTERM');
          await new Promise((res) => child.once('exit', res));
          return;
        }
      } catch {}
      await new Promise((res) => setTimeout(res, 100));
    }
    child.kill('SIGKILL');
    throw new Error(`PocketBase failed to boot (exit=${child.exitCode}): ${output}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

test('migrations 20261202, comment_report gateway contract, verification priority, and retention delivery confirmation', async (t) => {
  const binary = await resolvePbBinary(process.env.PB_BINARY);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mail-outbox-contracts-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, 'pb_data');
  const emptyMigDir = path.join(root, 'empty_migrations');
  const migDir = path.join(root, 'pb_migrations');
  const hooksDir = path.join(root, 'pb_hooks');
  await mkdir(emptyMigDir);
  await mkdir(migDir);
  await cp(path.join(REPO_ROOT, 'pb_hooks'), hooksDir, { recursive: true });

  await writeFile(path.join(hooksDir, 'zz_mail_contracts_fixture.pb.js'), `
    function mkUser(dao, email) {
      var u = new Record(dao.findCollectionByNameOrId('users'));
      u.set('email', email);
      u.set('username', email.split('@')[0]);
      u.setPassword('TestPass123456!');
      u.refreshTokenKey();
      dao.saveRecord(u);
      return u;
    }

    $app.rootCmd.addCommand(new Command({
      use: 'seed-pre-1202',
      run: function () {
        var dao = $app.dao();
        var uSent = mkUser(dao, 'sentuser@example.com');
        var uFailed = mkUser(dao, 'faileduser@example.com');
        var stCol = dao.findCollectionByNameOrId('account_retention_state');
        function mkState(u) {
          var s = new Record(stCol);
          s.set('user', u.id);
          s.set('reminder_due_at', '2026-11-01 00:00:00.000Z');
          s.set('reminder_sent_at', '2026-11-10 00:00:00.000Z');
          s.set('cleanup_eligible_at', '2026-11-25 00:00:00.000Z');
          s.set('reminder_attempts', 1);
          dao.saveRecord(s);
          return s;
        }
        mkState(uSent);
        mkState(uFailed);
        var ob = new Record(dao.findCollectionByNameOrId('mail_outbox'));
        ob.set('dedupe_key', 'account-retention:' + uSent.id);
        ob.set('event_id', 'sentOutboxEventId00001');
        ob.set('status', 'sent');
        ob.set('category', 'account_retention_notice');
        ob.set('template_key', 'account_retention_notice');
        ob.set('attempt', 1);
        dao.saveRecord(ob);
        dao.db().newQuery('UPDATE mail_outbox SET updated = {:u} WHERE id = {:id}')
          .bind({ u: '2026-11-12 06:00:00.000Z', id: ob.id }).execute();
      },
    }));

    $app.rootCmd.addCommand(new Command({
      use: 'verify-contracts',
      run: function () {
        var dao = $app.dao();
        var outbox = require(__hooks + '/lib/mail_outbox.js');
        var gw = require(__hooks + '/lib/mail_gateway.js');

        // 1) Backfill states
        var backfilled = {};
        var states = dao.findRecordsByFilter('account_retention_state', 'id != ""', 'created', 10, 0);
        for (var i = 0; i < states.length; i++) {
          var u = dao.findRecordById('users', states[i].getString('user'));
          backfilled[u.getString('email')] = {
            queued: states[i].getString('reminder_queued_at'),
            sent: states[i].getString('reminder_sent_at'),
            cleanup: states[i].getString('cleanup_eligible_at'),
          };
        }

        // 2) Live retention confirmation via mail_outbox.processBatch (including empty cleanup_eligible_at)
        var uLive = mkUser(dao, 'liveconfirm@example.com');
        var sLive = new Record(dao.findCollectionByNameOrId('account_retention_state'));
        sLive.set('user', uLive.id);
        sLive.set('reminder_due_at', '2026-11-01 00:00:00.000Z');
        sLive.set('reminder_queued_at', '2026-11-10 00:00:00.000Z');
        sLive.set('cleanup_eligible_at', '');
        sLive.set('reminder_attempts', 1);
        dao.saveRecord(sLive);

        // 3) Enqueue comment_report + retention + priority verification check
        var sentPayloads = [];
        var origSend = gw.send;
        gw.send = function (payload) {
          sentPayloads.push(payload);
          return { ok: true };
        };
        try {
          dao.runInTransaction(function (txDao) {
            outbox.enqueue(txDao, {
              dedupeKey: 'comment_report:rep1:admin:adm1',
              category: 'comment_report_notification',
              recipient: 'admin@example.com',
              templateKey: 'comment_report',
              variables: {
                commenter: 'Reader',
                content: 'Reported text',
                reportReason: 'Spam link',
                reporterIp: '203.0.113.10',
                postTitle: 'Security Guide',
                postUrl: 'https://hlydwz.com/posts/security-guide',
              },
            });
            outbox.enqueue(txDao, {
              dedupeKey: 'account-retention:' + uLive.id,
              category: 'account_retention_notice',
              recipient: 'liveconfirm@example.com',
              templateKey: 'account_retention_notice',
              variables: { displayName: 'Live', cleanupDate: '2026-11-25', siteUrl: 'https://hlydwz.com' },
            });
          });
          outbox.processBatch(Date.now(), 5);

          // 4) Priority slot: enqueue 2 comment_notification rows BEFORE 1 comment_verification row;
          //    leaseBatch(now, 1) must select comment_verification first.
          var notif1;
          var verifId;
          dao.runInTransaction(function (txDao) {
            notif1 = outbox.enqueue(txDao, {
              dedupeKey: 'prio:notif:1',
              category: 'comment_notification',
              recipient: 'author@example.com',
              templateKey: 'comment_new',
              variables: { postTitle: 'P', commenter: 'A', content: 'Hi', postUrl: 'https://hlydwz.com/posts/p' },
            }).outboxId;
            outbox.enqueue(txDao, {
              dedupeKey: 'prio:notif:2',
              category: 'comment_notification',
              recipient: 'author@example.com',
              templateKey: 'comment_new',
              variables: { postTitle: 'P', commenter: 'B', content: 'Hi2', postUrl: 'https://hlydwz.com/posts/p' },
            });
            verifId = outbox.enqueue(txDao, {
              dedupeKey: 'prio:verif:1',
              category: 'comment_verification',
              recipient: 'reader@example.com',
              templateKey: 'comment_verification',
              variables: { code: '123456' },
            }).outboxId;
          });
          var firstLeased = outbox._leaseBatch(Date.now(), 1);
          var sLiveAfter = dao.findRecordById('account_retention_state', sLive.id);

          console.log('CONTRACT_RESULT ' + JSON.stringify({
            backfilled: backfilled,
            sentPayloads: sentPayloads,
            liveAfter: {
              sent: sLiveAfter.getString('reminder_sent_at'),
              cleanup: sLiveAfter.getString('cleanup_eligible_at'),
            },
            priorityPickedVerif: firstLeased.length === 1 && firstLeased[0].id === verifId && verifId !== notif1,
          }));
        } finally {
          gw.send = origSend;
        }
      },
    }));
  `);

  const env = {
    ...process.env,
    PB_ENCRYPTION_KEY: '0'.repeat(64),
    ADMIN_AUTH_HASH_SECRET: 'test-admin-hash-secret-000000000000000000000000',
    MAIL_HASH_SECRET: 'test-mail-hash-secret-0000000000000000000000000',
    MAIL_INTERNAL_SECRET: 'test-mail-internal-secret-00000000000000000000',
    MAIL_ARCHIVE_HMAC_SECRET: 'test-mail-archive-secret-000000000000000000000',
    ADMIN_AUTH_INTERNAL_SECRET: 'test-admin-internal-secret-000000000000000000',
    PUBLIC_SITE_URL: 'https://hlydwz.com',
  };

  // Phase 1: bootstrap system tables, then apply all pre-20261202 migrations and seed legacy rows
  await bootOnce(binary, await freePort(), { dataDir, migDir: emptyMigDir, hooksDir, env });
  const allMigs = (await readdir(path.join(REPO_ROOT, 'pb_migrations'))).sort();
  for (const file of allMigs) {
    if (!file.startsWith('20261202')) {
      await copyFile(path.join(REPO_ROOT, 'pb_migrations', file), path.join(migDir, file));
    }
  }
  await bootOnce(binary, await freePort(), { dataDir, migDir, hooksDir, env });

  const seedProc = spawnSync(binary, ['seed-pre-1202', '--dir', dataDir, '--migrationsDir', migDir, '--hooksDir', hooksDir], {
    env, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(seedProc.status, 0, seedProc.stdout + seedProc.stderr);

  // Phase 2: add the two 20261202 migrations and boot to apply them
  for (const file of allMigs) {
    if (file.startsWith('20261202')) {
      await copyFile(path.join(REPO_ROOT, 'pb_migrations', file), path.join(migDir, file));
    }
  }
  await bootOnce(binary, await freePort(), { dataDir, migDir, hooksDir, env });

  const verifyProc = spawnSync(binary, ['verify-contracts', '--dir', dataDir, '--migrationsDir', migDir, '--hooksDir', hooksDir], {
    env, encoding: 'utf8', timeout: 20000,
  });
  const combined = verifyProc.stdout + verifyProc.stderr;
  assert.equal(verifyProc.status, 0, combined);
  const match = combined.match(/CONTRACT_RESULT (\{[^\n]+\})/);
  assert.ok(match, combined);
  const result = JSON.parse(match[1]);

  // 1) Backfill SQL assertions
  assert.equal(result.backfilled['sentuser@example.com'].queued, '2026-11-10 00:00:00.000Z');
  assert.equal(result.backfilled['sentuser@example.com'].sent, '2026-11-12 06:00:00.000Z');
  assert.equal(result.backfilled['sentuser@example.com'].cleanup, '2026-11-27 06:00:00.000Z');
  assert.equal(result.backfilled['faileduser@example.com'].queued, '2026-11-10 00:00:00.000Z');
  assert.equal(result.backfilled['faileduser@example.com'].sent, '');

  // 2) Both sent gateway payloads must satisfy admin-auth's real validateMailPayload contract
  assert.equal(result.sentPayloads.length, 2);
  for (const payload of result.sentPayloads) {
    const validated = validateMailPayload(payload);
    assert.equal(validated.category, payload.category);
    assert.match(validated.messageId, /^mail_[A-Za-z0-9_-]{22}$/);
  }
  const reportPayload = result.sentPayloads.find((p) => p.category === 'comment_report');
  assert.ok(reportPayload, 'comment_report payload must be sent with category comment_report');
  assert.equal(reportPayload.subject, '博客评论举报待审核');
  assert.ok(reportPayload.text.includes('举报理由：Spam link'));

  // 3) Live retention delivery confirmation must populate reminder_sent_at and valid +15d cleanup_eligible_at even when prior cleanup_eligible_at was empty
  assert.ok(result.liveAfter.sent, 'reminder_sent_at must be populated on sent confirmation');
  assert.ok(result.liveAfter.cleanup, 'cleanup_eligible_at must be populated even if previously empty');
  const sentMs = Date.parse(result.liveAfter.sent.replace(' ', 'T'));
  const cleanupMs = Date.parse(result.liveAfter.cleanup.replace(' ', 'T'));
  assert.ok(Number.isFinite(sentMs) && Number.isFinite(cleanupMs));
  assert.equal(cleanupMs - sentMs, 15 * 24 * 60 * 60 * 1000);

  // 4) Priority slot assertion
  assert.equal(result.priorityPickedVerif, true, 'leaseBatch must prioritize comment_verification ahead of backlog');
});
