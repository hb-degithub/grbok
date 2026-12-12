import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, resolvePbBinary } from './harness.mjs';

test('PocketBase overview counts all matching rows and surfaces database failures', async (t) => {
  const binary = await resolvePbBinary(process.env.PB_BINARY);
  const root = await mkdtemp(path.join(os.tmpdir(), 'mail-overview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hooks = path.join(root, 'hooks');
  await mkdir(hooks);
  await copyFile(path.join(REPO_ROOT, 'pb_hooks/lib/mail_admin.js'), path.join(hooks, 'mail_admin.js'));
  for (const [name, body] of Object.entries({
    mail_gateway: 'module.exports = { status: function () { return { configured: true }; } };',
    admin_step_up: 'module.exports = { requireAdminStepUp: function () {} };',
    mail_smtp_config: 'module.exports = {};',
    mail_templates: 'module.exports = {};',
  })) {
    await writeFile(path.join(hooks, name + '.js'), body);
  }
  await writeFile(path.join(hooks, 'overview.pb.js'), `
    $app.rootCmd.addCommand(new Command({ use: 'check-overview', run: function () {
      var overview = require(__hooks + '/mail_admin.js').overview;
      var db = $app.dao().db();
      function run(sql) { db.newQuery(sql).execute(); }
      function capture(code, data) { console.log('OVERVIEW ' + JSON.stringify([code, data])); }
      run("CREATE TABLE mail_delivery_logs (result TEXT, created TEXT)");
      run("CREATE TABLE mail_outbox (status TEXT)");
      overview({ json: capture });
      run("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO mail_delivery_logs SELECT CASE WHEN i<=900 THEN 'sent' ELSE 'failed' END, strftime('%Y-%m-%d %H:%M:%fZ','now','-1 hour') FROM n");
      run("INSERT INTO mail_delivery_logs VALUES ('failed', strftime('%Y-%m-%d %H:%M:%fZ','now','-25 hours'))");
      run("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<800) INSERT INTO mail_outbox SELECT 'pending' FROM n");
      run("INSERT INTO mail_outbox VALUES ('processing'),('retry'),('failed'),('sent'),('cancelled')");
      overview({ json: capture });
      run("DROP TABLE mail_outbox");
      overview({ json: capture });
    }}));
  `);
  const proc = spawnSync(binary, ['check-overview', '--dir', path.join(root, 'data'), '--hooksDir', hooks], {
    cwd: root, env: { ...process.env, ADMIN_IP: '' }, encoding: 'utf8', timeout: 15000,
  });
  const output = proc.stdout + proc.stderr;
  assert.equal(proc.status, 0, output);
  const results = [...output.matchAll(/OVERVIEW (\[[^\n]+\])/g)].map((match) => JSON.parse(match[1]));
  assert.equal(results.length, 3, output);
  const [[emptyCode, empty], [code, data], [errorCode, error]] = results;
  assert.equal(emptyCode, 200);
  assert.deepEqual(empty.summary, {
    sent_24h: 0, failed_24h: 0, success_rate: 0, pending: 0, processing: 0, retry: 0, failed_outbox: 0,
  });
  assert.equal(code, 200);
  assert.deepEqual(data.summary, {
    sent_24h: 900, failed_24h: 100, success_rate: 90, pending: 800, processing: 1, retry: 1, failed_outbox: 1,
  });
  assert.equal(errorCode, 503);
  assert.equal(error.code, 'MAIL_OVERVIEW_UNAVAILABLE');
  assert.equal(error.summary, undefined);
});
