import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '../../..');

function makeTaskRecord(fields) {
  const data = { ...fields };
  return {
    id: data.id,
    getString(name) {
      return data[name] == null ? '' : String(data[name]);
    },
    get(name) {
      return data[name];
    },
    set(name, value) {
      data[name] = value;
    },
    _data: data,
  };
}

function loadCacheAdmin({ records = [], configCreds = null, describeTasks }) {
  const source = fs.readFileSync(path.join(ROOT, 'pb_hooks/lib/cache_admin.js'), 'utf8');
  const module = { exports: {} };
  const saved = [];
  const describeCalls = [];

  const dao = {
    findRecordsByFilter() {
      return records;
    },
    saveRecord(rec) {
      saved.push(rec._data ? { ...rec._data } : rec);
    },
  };

  const sandbox = {
    module,
    exports: module.exports,
    Date,
    $app: { dao: () => dao },
    $os: { getenv: () => '' },
    require(id) {
      if (id === './admin_step_up.js') {
        return { requireAdminStepUp: () => ({ actorId: 'super-1' }) };
      }
      if (id === './admin_security_audit.js') {
        return { writeSecurityAudit: () => {} };
      }
      if (id === './security_rate_limit.js') {
        return { consume: () => ({ allowed: true }) };
      }
      if (id === './cache_esa_config.js') {
        return { resolve: () => configCreds, readPublic: () => ({}), save: () => ({}) };
      }
      if (id === './cache_esa_gateway.js') {
        return {
          purge: () => ({ taskId: 't-1' }),
          describeTasks(creds, taskId) {
            describeCalls.push({ creds, taskId });
            return describeTasks(creds, taskId);
          },
        };
      }
      throw new Error('Unexpected require: ' + id);
    },
  };

  vm.runInNewContext(source, sandbox, { filename: 'pb_hooks/lib/cache_admin.js' });
  return { mod: module.exports, saved, describeCalls };
}

test('cache_admin.tasks syncs submitted tasks via null credentials fallback (.env / STS)', () => {
  const rec = makeTaskRecord({
    id: 'rec-1',
    task_id: 'esa-task-99',
    type: 'purgeall',
    content: [],
    status: 'submitted',
    message: '',
    created: '2026-12-30 01:00:00.000Z',
  });

  const { mod, saved, describeCalls } = loadCacheAdmin({
    records: [rec],
    configCreds: null,
    describeTasks: () => [{ taskId: 'esa-task-99', status: 'Complete' }],
  });

  let responseStatus = 0;
  let responseBody = null;
  mod.tasks({
    json(status, body) {
      responseStatus = status;
      responseBody = body;
      return body;
    },
  });

  assert.equal(responseStatus, 200);
  assert.deepEqual(describeCalls, [{ creds: null, taskId: 'esa-task-99' }]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'complete');
  assert.equal(responseBody.items[0].status, 'complete');
});

test('cache_admin.tasks still returns task list when describeTasks fails with ESA_NOT_CONFIGURED', () => {
  const rec = makeTaskRecord({
    id: 'rec-2',
    task_id: 'esa-task-100',
    type: 'file',
    content: ['https://hlydwz.com/'],
    status: 'submitted',
    message: '',
    created: '2026-12-30 01:05:00.000Z',
  });

  const { mod, saved } = loadCacheAdmin({
    records: [rec],
    configCreds: null,
    describeTasks: () => {
      throw new Error('ESA_NOT_CONFIGURED');
    },
  });

  let responseBody = null;
  mod.tasks({
    json(_status, body) {
      responseBody = body;
      return body;
    },
  });

  assert.equal(saved.length, 0);
  assert.equal(responseBody.items.length, 1);
  assert.equal(responseBody.items[0].status, 'submitted');
});
