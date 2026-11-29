'use strict';

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

var repoRoot = path.resolve(__dirname, '..', '..');

function fail(message) { throw new Error(message); }
function assert(value, message) { if (!value) fail(message); }
function assertEqual(actual, expected, message) {
  if (actual !== expected) fail(message + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}
function assertThrowsCode(action, code, message) {
  try { action(); } catch (error) {
    assertEqual(error.code, code, message);
    return;
  }
  fail(message + ': expected throw ' + code);
}
function read(relativePath) { return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'); }

function record(collectionName, id, values) {
  return {
    id: id,
    collection: { name: collectionName, id: collectionName },
    values: Object.assign({}, values || {}),
    get: function (key) { return this.values[key]; },
    set: function (key, value) { this.values[key] = value; },
  };
}

function createDao() {
  var tables = {
    mail_archive_request_nonces: [],
    mail_archive_batches: [],
    mail_archive_retention_tombstones: [],
    mail_delivery_logs: [],
  };
  var sequence = 0;
  return {
    tables: tables,
    findCollectionByNameOrId: function (name) { return { name: name, id: name }; },
    newRecord: function (collection) { return record(collection.name, 'new-' + (++sequence), {}); },
    saveRecord: function (item) {
      var table = tables[item.collection.name];
      if (table.indexOf(item) === -1) table.push(item);
    },
    deleteRecord: function (item) {
      var table = tables[item.collection.name];
      var index = table.indexOf(item);
      if (index !== -1) table.splice(index, 1);
    },
    findRecordById: function (collection, id) {
      var found = tables[collection].filter(function (item) { return item.id === id || item.get('batch_id') === id; })[0];
      if (!found) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return found;
    },
    findFirstRecordByFilter: function (collection, filter, params) {
      var rows = this.findRecordsByFilter(collection, filter, '', 1, 0, params);
      if (!rows.length) throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      return rows[0];
    },
    findRecordsByFilter: function (collection, filter, sort, limit, offset, params) {
      var rows = tables[collection].slice();
      if (collection === 'mail_archive_request_nonces') {
        if (filter.indexOf('nonce =') !== -1) rows = rows.filter(function (item) { return item.get('nonce') === params.nonce; });
        if (filter.indexOf('expires_at <') !== -1) rows = rows.filter(function (item) { return Date.parse(item.get('expires_at')) < Date.parse(params.now); });
      } else if (collection === 'mail_archive_retention_tombstones') {
        if (filter.indexOf('batch_id =') !== -1) rows = rows.filter(function (item) { return item.get('batch_id') === params.batch; });
        if (filter.indexOf('expires_at <=') !== -1) rows = rows.filter(function (item) { return Date.parse(item.get('expires_at')) <= Date.parse(params.now); });
      } else if (collection === 'mail_archive_batches') {
        if (filter.indexOf('batch_id =') !== -1) rows = rows.filter(function (item) { return item.get('batch_id') === params.batch; });
        if (filter.indexOf('status = "committed"') !== -1) rows = rows.filter(function (item) { return item.get('status') === 'committed'; });
        if (filter.indexOf('retention_confirmed_at = null') !== -1) rows = rows.filter(function (item) { return !item.get('retention_confirmed_at'); });
        if (filter.indexOf('max_created_at <') !== -1) rows = rows.filter(function (item) { return Date.parse(item.get('max_created_at')) < Date.parse(params.cutoff); });
        if (filter.indexOf('batch_id >') !== -1) rows = rows.filter(function (item) { return String(item.get('batch_id')) > String(params.cursor); });
        if (sort === 'batch_id') rows.sort(function (a, b) { return String(a.get('batch_id')).localeCompare(String(b.get('batch_id'))); });
      } else if (collection === 'mail_delivery_logs') {
        if (filter.indexOf('archive_batch_id = null') !== -1) rows = rows.filter(function (item) { return !item.get('archive_batch_id'); });
        else if (filter.indexOf('archive_batch_id =') !== -1) rows = rows.filter(function (item) { return item.get('archive_batch_id') === params.batch; });
        if (filter.indexOf('created <') !== -1) rows = rows.filter(function (item) { return Date.parse(item.get('created')) < Date.parse(params.cutoff); });
        rows.sort(function (a, b) {
          var byCreated = Date.parse(a.get('created')) - Date.parse(b.get('created'));
          return byCreated || String(a.get('event_id')).localeCompare(String(b.get('event_id')));
        });
      }
      return rows.slice(offset || 0, (offset || 0) + limit);
    },
  };
}

function security() {
  return {
    sha256: function (value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); },
    hs256: function (value, secret) { return crypto.createHmac('sha256', secret).update(String(value)).digest('hex'); },
    equal: function (left, right) {
      var a = Buffer.from(String(left)); var b = Buffer.from(String(right));
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    },
  };
}

function signedRequest(sec, secret, nowMs, nonce, method, requestPath, body) {
  var timestamp = String(nowMs);
  var bodySha256 = sec.sha256(body);
  var canonical = [timestamp, nonce, method.toUpperCase(), requestPath, bodySha256].join('\n');
  return {
    timestamp: timestamp,
    nonce: nonce,
    method: method,
    path: requestPath,
    rawBody: body,
    bodySha256: bodySha256,
    signature: sec.hs256(canonical, secret),
  };
}

function run() {
  var migration = read('pb_migrations/20260716121000_create_mail_archive_state.pb.js');
  [
    'mail_archive_batches', 'mail_archive_request_nonces', 'batch_id', 'status', 'cursor',
    'row_count', 'plaintext_sha256', 'gzip_sha256', 'cipher_sha256', 'cipher_size',
    'age_recipient_fingerprint', 'object_key', 'manifest_sha256', 'prepared_at',
    'sealed_at', 'uploaded_at', 'committed_at', 'last_error_class', 'archive_batch_id',
    'idx_mail_archive_nonce_expiry', 'idx_mail_delivery_logs_archive_batch',
  ].forEach(function (needle) { assert(migration.indexOf(needle) !== -1, 'archive migration missing ' + needle); });
  var archiveDown = migration.split('}, (db) => {')[1] || '';
  assert(archiveDown.indexOf('archive_batch_id') !== -1 && archiveDown.indexOf('removeField') !== -1, 'archive down migration removes archive_batch_id');
  var retentionMigration = read('pb_migrations/20260716122000_add_mail_archive_retention_state.pb.js');
  ['retention_confirmed_at', 'idx_mail_archive_batches_retention_due'].forEach(function (needle) {
    assert(retentionMigration.indexOf(needle) !== -1, 'archive retention migration missing ' + needle);
  });
  var activeMigration = read('pb_migrations/20260716123000_add_mail_archive_active_slot.pb.js');
  ['active_slot', 'idx_mail_archive_batches_one_active', 'CREATE UNIQUE INDEX'].forEach(function (needle) {
    assert(activeMigration.indexOf(needle) !== -1, 'archive active-slot migration missing ' + needle);
  });
  var tombstoneMigrationPath = path.join(repoRoot, 'pb_migrations', '20260716124000_add_mail_archive_retention_tombstones.pb.js');
  assert(fs.existsSync(tombstoneMigrationPath), 'archive retention tombstone migration is required');
  var tombstoneMigration = read('pb_migrations/20260716124000_add_mail_archive_retention_tombstones.pb.js');
  ['mail_archive_retention_tombstones', 'batch_id', 'confirmed_at', 'expires_at', 'idx_mail_archive_retention_tombstones_expiry'].forEach(function (needle) {
    assert(tombstoneMigration.indexOf(needle) !== -1, 'archive tombstone migration missing ' + needle);
  });
  ['object_key', 'cipher_sha256', 'manifest_sha256', 'fingerprint', 'max_created_at'].forEach(function (forbidden) {
    assert(tombstoneMigration.indexOf(forbidden) === -1, 'archive tombstone migration must not persist ' + forbidden);
  });
  var recipientMigrationPath = path.join(repoRoot, 'pb_migrations', '20260716125000_add_mail_archive_recipient_fingerprints.pb.js');
  assert(fs.existsSync(recipientMigrationPath), 'archive recipient fingerprint array migration is required');
  var recipientMigration = read('pb_migrations/20260716125000_add_mail_archive_recipient_fingerprints.pb.js');
  assert(recipientMigration.indexOf('age_recipient_fingerprints') !== -1, 'archive recipient migration stores the trusted fingerprint array');

  var dao = createDao();
  // 模拟 PB 0.22 DAO.runInTransaction：回调接收 txDao，返回值只能为空（非空会被当成事务错误），
  // 成功时事务本身返回 undefined。业务结果必须由回调写入外层变量。
  function runInTransaction(fn) {
    var returned = fn(dao);
    if (returned !== undefined && returned !== null) fail('runInTransaction callback returned a value; PB 0.22 treats it as a transaction error');
  }
  var sec = security();
  var secret = 'fixture-archive-hmac-secret-at-least-32-characters';
  var now = Date.UTC(2026, 6, 16, 12, 0, 0);
  var authPath = path.join(repoRoot, 'pb_hooks', 'lib', 'mail_archive_auth.js');
  var auth = require(authPath);
  auth._setDependenciesForTests({ security: sec, secret: secret, runInTransaction: runInTransaction });

  var valid = signedRequest(sec, secret, now, 'nonce-fixture-0001', 'POST', '/api/blog-internal/mail-archive/prepare', '{"limit":5000}');
  assertEqual(auth.authenticateSignedJson(dao, valid, now).limit, 5000, 'valid signed body authenticates');
  assertThrowsCode(function () { auth.authenticateSignedJson(dao, valid, now); }, 'ARCHIVE_NONCE_REPLAY', 'nonce replay is rejected');

  delete require.cache[require.resolve(authPath)];
  auth = require(authPath);
  auth._setDependenciesForTests({ security: sec, secret: secret, runInTransaction: runInTransaction });
  assertThrowsCode(function () { auth.authenticateSignedJson(dao, valid, now); }, 'ARCHIVE_NONCE_REPLAY', 'nonce replay survives process restart');

  var stale = signedRequest(sec, secret, now - 301000, 'nonce-fixture-stale', 'POST', '/api/blog-internal/mail-archive/prepare', '{}');
  assertThrowsCode(function () { auth.authenticateSignedJson(dao, stale, now); }, 'ARCHIVE_TIMESTAMP_SKEW', 'timestamp skew is rejected');
  var mismatch = signedRequest(sec, secret, now, 'nonce-fixture-mismatch', 'POST', '/api/blog-internal/mail-archive/prepare', '{bad json');
  mismatch.bodySha256 = sec.sha256('different body');
  assertThrowsCode(function () { auth.authenticateSignedJson(dao, mismatch, now); }, 'ARCHIVE_BODY_HASH_MISMATCH', 'body hash is checked before JSON parsing');
  var expiredNonce = record('mail_archive_request_nonces', 'expired-nonce-row', { nonce: 'nonce-expired-fixture', expires_at: new Date(now - 1).toISOString() });
  dao.tables.mail_archive_request_nonces.push(expiredNonce);
  assertEqual(auth.cleanupExpiredNonces(dao, now, 100), 1, 'expired nonces are cleaned in a bounded batch');
  assert(dao.tables.mail_archive_request_nonces.indexOf(expiredNonce) === -1, 'expired nonce row is removed');
  assert(dao.tables.mail_archive_request_nonces.some(function (item) { return item.get('nonce') === valid.nonce; }), 'unexpired replay nonce remains durable');

  var archive = require(path.join(repoRoot, 'pb_hooks', 'lib', 'mail_archive.js'));
  var batchSequence = 0;
  archive._setDependenciesForTests({
    dao: function () { return dao; },
    runInTransaction: runInTransaction,
    randomBatchId: function () { batchSequence++; return 'batch-' + batchSequence; },
  });

  var cutoff = now - 7 * 24 * 60 * 60 * 1000;
  for (var i = 0; i < 5001; i++) {
    dao.tables.mail_delivery_logs.push(record('mail_delivery_logs', 'log-' + i, {
      event_id: 'event-' + String(i).padStart(5, '0'),
      created: new Date(cutoff - 1000 - i).toISOString(),
      category: 'account_verification', source_kind: 'account', result: 'sent',
      duration_ms: 25, attempt: 1, error_class: 'NONE', archive_batch_id: '',
    }));
  }
  dao.tables.mail_delivery_logs.push(record('mail_delivery_logs', 'at-cutoff', {
    event_id: 'event-cutoff', created: new Date(cutoff).toISOString(), category: 'account_verification',
    source_kind: 'account', result: 'sent', duration_ms: 1, attempt: 1, error_class: 'NONE', archive_batch_id: '',
  }));

  var prepared = archive.prepareBatch(now, 9000);
  assertEqual(prepared.row_count, 5000, 'prepare enforces the 5000 row cap');
  var repeatedPrepare = archive.prepareBatch(now, 9000);
  assertEqual(repeatedPrepare.batch_id, prepared.batch_id, 'concurrent/repeated prepare reuses the one incomplete batch');
  assertEqual(dao.tables.mail_archive_batches.length, 1, 'only one incomplete archive batch exists');
  assertEqual(dao.tables.mail_delivery_logs.filter(function (item) { return item.get('archive_batch_id') === prepared.batch_id; }).length, 5000, 'prepare reserves selected rows transactionally');
  assertEqual(dao.tables.mail_delivery_logs.filter(function (item) { return item.id === 'at-cutoff'; })[0].get('archive_batch_id'), '', 'cutoff is strict created less-than');
  assertEqual(archive.getPendingBatch().batch_id, prepared.batch_id, 'status returns the earliest incomplete batch for restart');

  var exported = archive.exportBatch(prepared.batch_id);
  assertEqual(exported.rows.length, 5000, 'export returns the reserved batch only');
  var expectedKeys = ['attempt','category','created_at','duration_ms','error_class','event_id','result','schema_version','source_kind'];
  assertEqual(Object.keys(exported.rows[0]).sort().join(','), expectedKeys.join(','), 'archive row has only nine whitelist keys');

  var invalidLog = dao.tables.mail_delivery_logs.filter(function (item) { return item.get('archive_batch_id') === prepared.batch_id; })[0];
  invalidLog.set('category', 'client-controlled-category');
  assertThrowsCode(function () { archive.exportBatch(prepared.batch_id); }, 'ARCHIVE_INVALID_CATEGORY', 'invalid enum fails export');
  invalidLog.set('category', 'account_verification');

  assertThrowsCode(function () { archive.markUploaded(prepared.batch_id, { cipher_sha256: 'a'.repeat(64), object_key: '2026-07/batch-1.jsonl.gz.age', manifest_sha256: 'b'.repeat(64) }); }, 'ARCHIVE_INVALID_TRANSITION', 'uploaded before seal is rejected');
  var sealedInput = {
    plaintext_sha256: '1'.repeat(64), gzip_sha256: '2'.repeat(64), cipher_sha256: '3'.repeat(64),
    cipher_size: 1234, age_recipient_fingerprints: ['1'.repeat(64), '2'.repeat(64)], object_key: '2026-07/batch-1.jsonl.gz.age',
  };
  archive.sealBatch(prepared.batch_id, sealedInput, now);
  assertThrowsCode(function () { archive.markUploaded(prepared.batch_id, { cipher_sha256: '4'.repeat(64), object_key: sealedInput.object_key, manifest_sha256: '5'.repeat(64) }, now); }, 'ARCHIVE_COMMIT_MISMATCH', 'uploaded transition requires sealed cipher hash');
  var uploadedInput = { cipher_sha256: sealedInput.cipher_sha256, object_key: sealedInput.object_key, manifest_sha256: '5'.repeat(64) };
  archive.markUploaded(prepared.batch_id, uploadedInput, now);
  assertThrowsCode(function () { archive.commitBatch(prepared.batch_id, { cipher_sha256: '6'.repeat(64), object_key: uploadedInput.object_key, manifest_sha256: uploadedInput.manifest_sha256 }, now); }, 'ARCHIVE_COMMIT_MISMATCH', 'commit mismatch deletes nothing');
  assertEqual(dao.tables.mail_delivery_logs.filter(function (item) { return item.get('archive_batch_id') === prepared.batch_id; }).length, 5000, 'failed commit preserves all logs');

  var committed = archive.commitBatch(prepared.batch_id, uploadedInput, now);
  assertEqual(committed.deleted, 5000, 'commit deletes exactly reserved rows');
  assertEqual(archive.commitBatch(prepared.batch_id, uploadedInput, now).idempotent, true, 'identical repeated commit returns prior success');
  assertThrowsCode(function () { archive.commitBatch(prepared.batch_id, { cipher_sha256: sealedInput.cipher_sha256, object_key: 'wrong', manifest_sha256: uploadedInput.manifest_sha256 }, now); }, 'ARCHIVE_COMMIT_MISMATCH', 'different repeated commit is rejected');
  assertThrowsCode(function () { archive.exportBatch('unknown-batch'); }, 'ARCHIVE_BATCH_NOT_FOUND', 'unknown batch is rejected');
  assertEqual(archive.getPendingBatch(), null, 'committed batch is not returned as pending');
  var restoreDescriptor = archive.restoreDescriptor(prepared.batch_id);
  assertEqual(Object.keys(restoreDescriptor).sort().join(','), 'ageRecipientFingerprints,batchId,cipherSha256,cursor,manifestSha256,objectKey,rowCount', 'restore descriptor exposes only trusted committed fields');
  assertEqual(restoreDescriptor.ageRecipientFingerprints.join(','), ['1'.repeat(64), '2'.repeat(64)].join(','), 'restore descriptor preserves the sorted trusted recipient set');
  assertEqual(restoreDescriptor.batchId, prepared.batch_id, 'restore descriptor identifies the committed batch');
  assertEqual(restoreDescriptor.manifestSha256, uploadedInput.manifest_sha256, 'restore descriptor anchors the remote manifest hash');

  var retentionCutoff = '2026-04-16T12:00:00.000Z';
  for (var retentionIndex = 0; retentionIndex < 102; retentionIndex++) {
    var suffix = String(retentionIndex).padStart(3, '0');
    dao.tables.mail_archive_batches.push(record('mail_archive_batches', 'retention-' + suffix, {
      batch_id: 'retention-batch-' + suffix,
      status: 'committed',
      max_created_at: '2026-03-01T00:00:00.000Z',
      object_key: '2026-03/retention-batch-' + suffix + '.jsonl.gz.age',
      cipher_sha256: String(retentionIndex % 10).repeat(64),
      manifest_sha256: String((retentionIndex + 1) % 10).repeat(64),
      retention_confirmed_at: '',
    }));
  }
  dao.tables.mail_archive_batches.push(record('mail_archive_batches', 'retention-boundary', {
    batch_id: 'retention-boundary', status: 'committed', max_created_at: retentionCutoff,
    object_key: '2026-04/retention-boundary.jsonl.gz.age', cipher_sha256: 'a'.repeat(64),
    manifest_sha256: 'b'.repeat(64), retention_confirmed_at: '',
  }));
  dao.tables.mail_archive_batches.push(record('mail_archive_batches', 'retention-uncommitted', {
    batch_id: 'retention-uncommitted', status: 'uploaded', max_created_at: '2026-03-01T00:00:00.000Z',
    object_key: '2026-03/retention-uncommitted.jsonl.gz.age', cipher_sha256: 'c'.repeat(64),
    manifest_sha256: 'd'.repeat(64), retention_confirmed_at: '',
  }));

  var firstRetentionPage = archive.retentionDue(retentionCutoff, 500, '', now);
  assertEqual(firstRetentionPage.items.length, 100, 'retention due hard-caps each page at 100');
  assertEqual(firstRetentionPage.items[0].batchId, 'retention-batch-000', 'retention pagination is stable by batch ID');
  assertEqual(Object.keys(firstRetentionPage.items[0]).sort().join(','), 'batchId,cipherSha256,manifestObjectKey,maxCreatedAt,objectKey', 'retention DTO exposes only fixed fields');
  assertEqual(firstRetentionPage.items[0].manifestObjectKey, firstRetentionPage.items[0].objectKey + '.manifest.json', 'retention DTO derives the fixed manifest key');
  var secondRetentionPage = archive.retentionDue(retentionCutoff, 100, firstRetentionPage.cursor, now);
  assertEqual(secondRetentionPage.items.length, 2, 'retention cursor returns the remaining committed due rows');
  assertEqual(secondRetentionPage.cursor, null, 'retention final page has no cursor');

  var retentionTarget = firstRetentionPage.items[0];
  var retentionConfirmInput = { batchId: retentionTarget.batchId, objectKey: retentionTarget.objectKey, cipherSha256: retentionTarget.cipherSha256 };
  assertThrowsCode(function () {
    archive.confirmRetention({ batchId: retentionTarget.batchId, objectKey: '2026-03/different-batch.jsonl.gz.age', cipherSha256: retentionTarget.cipherSha256 }, Date.parse('2026-06-01T00:00:00.000Z'));
  }, 'ARCHIVE_RETENTION_MISMATCH', 'retention confirmation rechecks object identity');
  var retentionConfirmed = archive.confirmRetention(retentionConfirmInput, Date.parse('2026-06-01T00:00:00.000Z'));
  assertEqual(retentionConfirmed.status, 'retention_confirmed', 'retention confirmation removes full batch metadata only after remote deletion');
  assertEqual(dao.tables.mail_archive_batches.some(function (item) { return item.get('batch_id') === retentionTarget.batchId; }), false, 'confirmed batch metadata does not survive 90 day retention');
  assertEqual(dao.tables.mail_archive_retention_tombstones.length, 1, 'retention confirmation creates one minimal tombstone');
  assertEqual(Object.keys(dao.tables.mail_archive_retention_tombstones[0].values).sort().join(','), 'batch_id,confirmed_at,expires_at', 'tombstone contains only idempotency fields');
  assertEqual(archive.confirmRetention(retentionConfirmInput, Date.parse('2026-06-01T00:00:00.000Z')).idempotent, true, 'retention confirmation is idempotent');
  assertEqual(archive.cleanupRetentionTombstones(Date.parse('2026-06-08T00:00:00.000Z'), 100), 1, 'seven day tombstone is deleted on schedule');
  assertEqual(dao.tables.mail_archive_retention_tombstones.length, 0, 'expired tombstone metadata is gone');
  assertThrowsCode(function () {
    archive.confirmRetention({ batchId: 'retention-boundary', objectKey: '2026-04/retention-boundary.jsonl.gz.age', cipherSha256: 'a'.repeat(64) }, Date.parse('2026-07-15T12:00:00.000Z'));
  }, 'ARCHIVE_RETENTION_NOT_DUE', 'retention confirmation uses a strict 90-day event-time cutoff');
  assertThrowsCode(function () {
    archive.confirmRetention({ batchId: 'retention-uncommitted', objectKey: '2026-03/retention-uncommitted.jsonl.gz.age', cipherSha256: 'c'.repeat(64) }, Date.parse('2026-06-01T00:00:00.000Z'));
  }, 'ARCHIVE_RETENTION_NOT_COMMITTED', 'uncommitted batch can never be retention-confirmed');

  var routes = read('pb_hooks/mail_archive.pb.js');
  var archivePrefix = '/api/blog-internal/mail-archive/';
  ['status', 'prepare', 'export', 'seal', 'uploaded', 'commit', 'restore-descriptor', 'retention-due', 'retention-confirm'].forEach(function (route) {
    assert(routes.indexOf("routerAdd('POST', '" + archivePrefix + route + "'") !== -1, 'missing archive route ' + route);
    assert(routes.indexOf("handleSignedRoute(e, '" + archivePrefix + route + "'") !== -1, 'missing signed archive handler ' + route);
  });
  var routeAuth = read('pb_hooks/lib/mail_archive_auth.js');
  assert(routeAuth.indexOf("code = 'ARCHIVE_AUTH_REJECTED'") !== -1, 'route hides the exact authentication mismatch');
  assert(routes.indexOf("cronAdd('mail-archive-nonce-cleanup'") !== -1, 'nonce cleanup is scheduled');
  assert(routes.indexOf("cronAdd('mail-archive-retention-tombstone-cleanup'") !== -1, 'retention tombstone cleanup is scheduled');

  archive._resetDependenciesForTests();
  auth._resetDependenciesForTests();
  process.stdout.write('PASS archive schema, signed auth, projection, transitions, idempotency and zero-delete guarantees\n');
}

run();
