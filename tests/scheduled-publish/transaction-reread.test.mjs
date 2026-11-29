// A2 单元测试：用最小 JSVM 替身验证「发布判定在事务内重读 status/scheduled_at」。
//
// 真实 PB 的 findRecordsByFilter 与 runInTransaction 之间没有可注入窗口，
// 因此这里用 vm 执行仓库里的 pb_hooks/scheduled_publish.pb.js 本身，
// 只替换 $app.dao()：候选查询返回快照，事务内 findRecordById 读取的是
// 被并发修改后的最新状态。用于证明：
//   * 不使用候选查询结果直接发布（事务内必须重读）；
//   * 选中后被撤稿/归档/改期/删除的记录不会被发布；
//   * UTC 比较、幂等、单条失败隔离、模型级不变量与 cron 注册。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.join(HERE, '..', '..', 'pb_hooks', 'scheduled_publish.pb.js');
const FAKE_HOOKS_DIR = '/tmp/fake_pb_hooks';

function toRecord(data) {
  return {
    id: data.id,
    __data: { scheduled_at: '', published_at: '', title: '', ...data },
    get(field) {
      return this.__data[field];
    },
    getString(field) {
      const value = this.__data[field];
      return value === null || value === undefined ? '' : String(value);
    },
    set(field, value) {
      this.__data[field] = value;
    },
  };
}

/**
 * 最小 DAO 替身：
 * - findRecordsByFilter 按生产过滤条件（draft && scheduled_at 非空 && <= now）返回快照；
 * - onSelect 在「候选已选出、事务尚未开始」时修改 store，模拟并发撤稿/改期/删除；
 * - findRecordById / saveRecord / runInTransaction 语义与 PB 一致（事务回滚靠抛错）。
 */
function createFakeContext({ records = [], onSelect = null, failSaveIds = [] } = {}) {
  const store = new Map(records.map((record) => [record.id, { scheduled_at: '', published_at: '', title: '', ...record }]));
  const saved = [];

  const dao = {
    findRecordsByFilter(collection, filter, sort, limit, offset, params) {
      const now = String((params && params.now) || '');
      const rows = [...store.values()]
        .filter((row) => row.status === 'draft' && row.scheduled_at && row.scheduled_at <= now)
        .sort((a, b) => (a.scheduled_at < b.scheduled_at ? -1 : a.scheduled_at > b.scheduled_at ? 1 : 0))
        .slice(offset, offset + limit)
        .map(toRecord);
      if (typeof onSelect === 'function') onSelect(store);
      return rows;
    },
    findRecordById(collection, id) {
      if (!store.has(id)) throw new Error(`record ${id} not found`);
      return toRecord(store.get(id));
    },
    saveRecord(record) {
      if (failSaveIds.includes(record.id)) throw new Error(`forced save failure for ${record.id}`);
      store.set(record.id, { ...record.__data });
      saved.push(record.id);
    },
    runInTransaction(callback) {
      callback(dao);
    },
  };

  return { store, dao, saved };
}

function loadHook({ dao }) {
  const source = readFileSync(HOOK_PATH, 'utf8');
  const cronJobs = [];
  const modelHooks = {};
  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    module: { exports: {} },
    __hooks: FAKE_HOOKS_DIR,
    $app: { dao: () => dao },
    cronAdd(id, expr, handler) {
      cronJobs.push({ id, expr, handler });
    },
    onModelBeforeCreate(handler, collection) {
      modelHooks.beforeCreate = { handler, collection };
    },
    onModelBeforeUpdate(handler, collection) {
      modelHooks.beforeUpdate = { handler, collection };
    },
  };
  sandbox.require = (request) => {
    if (request === `${FAKE_HOOKS_DIR}/scheduled_publish.pb.js`) return sandbox.module.exports;
    throw new Error(`unexpected require: ${request}`);
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'scheduled_publish.pb.js' });
  return { exports: sandbox.module.exports, cronJobs, modelHooks };
}

// vm 里创建的数组属于另一个 realm：先拷回宿主 realm 再比较（deepStrictEqual 会比较原型）。
const ids = (summary) => Array.from(summary.published || []);

const dueRecord = (overrides = {}) => ({
  id: 'post_due',
  title: '到点文章',
  status: 'draft',
  scheduled_at: '2026-12-01 00:30:00.000Z',
  published_at: '',
  ...overrides,
});

test('cron 只注册一次、每分钟执行、回调可被调用', () => {
  const { dao } = createFakeContext();
  const { cronJobs } = loadHook({ dao });
  assert.equal(cronJobs.length, 1, '必须恰好注册一个 cron job');
  assert.equal(cronJobs[0].id, 'scheduled-publish');
  assert.equal(cronJobs[0].expr, '* * * * *');
  assert.equal(typeof cronJobs[0].handler, 'function');
});

test('到点草稿：同一事务内发布、published_at 取计划时间、清除排期', () => {
  const { dao, store } = createFakeContext({ records: [dueRecord()] });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), ['post_due']);
  assert.equal(summary.failed, 0);

  const stored = store.get('post_due');
  assert.equal(stored.status, 'published');
  assert.equal(stored.scheduled_at, '');
  assert.equal(stored.published_at, '2026-12-01 00:30:00.000Z');
});

test('选中后被并发撤稿（draft→archived）：事务内重读，不发布', () => {
  const { dao, store, saved } = createFakeContext({
    records: [dueRecord()],
    onSelect: (rows) => {
      const row = rows.get('post_due');
      row.status = 'archived';
    },
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), [], '撤稿/归档后不得发布（必须事务内重读 status）');
  assert.equal(summary.skipped, 1);
  assert.equal(saved.length, 0);
  assert.equal(store.get('post_due').status, 'archived');
});

test('选中后被改到未来：事务内重读 scheduled_at，不提前发布', () => {
  const { dao, store } = createFakeContext({
    records: [dueRecord()],
    onSelect: (rows) => {
      const row = rows.get('post_due');
      row.scheduled_at = '2026-12-02 00:30:00.000Z';
    },
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), []);
  assert.equal(summary.skipped, 1);
  assert.equal(store.get('post_due').status, 'draft');
  assert.equal(store.get('post_due').scheduled_at, '2026-12-02 00:30:00.000Z');
});

test('选中后被取消排期：事务内重读为空，不发布', () => {
  const { dao, store } = createFakeContext({
    records: [dueRecord()],
    onSelect: (rows) => {
      rows.get('post_due').scheduled_at = '';
    },
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), []);
  assert.equal(store.get('post_due').scheduled_at, '');
  assert.equal(store.get('post_due').status, 'draft');
});

test('选中后被删除：跳过而不是让整轮失败', () => {
  const { dao } = createFakeContext({
    records: [dueRecord()],
    onSelect: (rows) => {
      rows.delete('post_due');
    },
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), []);
  assert.equal(summary.failed, 0);
  assert.equal(summary.skipped, 1);
});

test('事务内非「记录不存在」错误计入 failed 并保持草稿（下一轮可重试）', () => {
  const { dao, store } = createFakeContext({
    records: [
      dueRecord({ id: 'locked', scheduled_at: '2026-12-01 00:00:00.000Z' }),
      dueRecord({ id: 'healthy', scheduled_at: '2026-12-01 00:10:00.000Z' }),
    ],
  });
  // 事务回调拿到的就是同一个 dao 对象，直接在该对象上注入故障。
  const originalFind = dao.findRecordById.bind(dao);
  dao.findRecordById = (collection, id) => {
    if (id === 'locked') throw new Error('database is locked');
    return originalFind(collection, id);
  };
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), ['healthy']);
  assert.equal(summary.failed, 1);
  assert.equal(store.get('locked').status, 'draft', '故障记录保持草稿等待下一轮');
});

test('幂等：连续两次运行只发布一次', () => {
  const { dao, store } = createFakeContext({ records: [dueRecord()] });
  const { exports } = loadHook({ dao });

  assert.deepEqual(ids(exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' })), ['post_due']);
  const second = exports.runScheduledPublish({ now: '2026-12-01T00:31:00.000Z' });
  assert.deepEqual(ids(second), []);
  assert.equal(store.get('post_due').status, 'published');
});

test('未到点 / 无排期 / 非草稿都不进入候选', () => {
  const { dao } = createFakeContext({
    records: [
      dueRecord({ id: 'future', scheduled_at: '2026-12-02 00:00:00.000Z' }),
      dueRecord({ id: 'no_schedule', scheduled_at: '' }),
      dueRecord({ id: 'archived', status: 'archived', scheduled_at: '2026-11-01 00:00:00.000Z' }),
      dueRecord({ id: 'published', status: 'published', scheduled_at: '2026-11-01 00:00:00.000Z' }),
    ],
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), []);
  assert.equal(summary.candidates, 0);
});

test('单条保存失败被隔离：其它到点文章照常发布', () => {
  const { dao, store } = createFakeContext({
    records: [
      dueRecord({ id: 'bad', scheduled_at: '2026-12-01 00:00:00.000Z' }),
      dueRecord({ id: 'good', scheduled_at: '2026-12-01 00:10:00.000Z' }),
    ],
    failSaveIds: ['bad'],
  });
  const { exports } = loadHook({ dao });

  const summary = exports.runScheduledPublish({ now: '2026-12-01T00:30:00.000Z' });
  assert.deepEqual(ids(summary), ['good']);
  assert.equal(summary.failed, 1);
  assert.equal(store.get('good').status, 'published');
  assert.equal(store.get('bad').status, 'draft', '失败记录保持草稿，下一轮可重试');
});

test('now 支持 ISO / PB UTC 空格格式 / Date 对象，非法 now 抛错', () => {
  for (const now of ['2026-12-01T00:30:00.000Z', '2026-12-01 00:30:00.000Z', new Date('2026-12-01T00:30:00.000Z')]) {
    const { dao, store } = createFakeContext({ records: [dueRecord()] });
    const { exports } = loadHook({ dao });
    const summary = exports.runScheduledPublish({ now });
    assert.deepEqual(ids(summary), ['post_due'], `now=${String(now)} 应发布`);
    assert.equal(store.get('post_due').status, 'published');
  }

  const { dao } = createFakeContext({ records: [dueRecord()] });
  const { exports } = loadHook({ dao });
  assert.throws(() => exports.runScheduledPublish({ now: 'not-a-date' }), /now/i);
});

test('模型级不变量：非 draft 清排期，draft 保留排期', () => {
  const { dao } = createFakeContext();
  const { modelHooks } = loadHook({ dao });
  assert.ok(modelHooks.beforeCreate, '必须注册创建模型钩子');
  assert.ok(modelHooks.beforeUpdate, '必须注册更新模型钩子');
  assert.equal(modelHooks.beforeCreate.collection, 'posts');
  assert.equal(modelHooks.beforeUpdate.collection, 'posts');

  const published = toRecord({ status: 'published', scheduled_at: '2026-12-01 00:00:00.000Z' });
  modelHooks.beforeUpdate.handler({ model: published });
  assert.equal(published.getString('scheduled_at'), '', 'published 必须清除排期');

  const archived = toRecord({ status: 'archived', scheduled_at: '2026-12-01 00:00:00.000Z' });
  modelHooks.beforeCreate.handler({ model: archived });
  assert.equal(archived.getString('scheduled_at'), '', 'archived 必须清除排期');

  const draft = toRecord({ status: 'draft', scheduled_at: '2026-12-01 00:00:00.000Z' });
  modelHooks.beforeUpdate.handler({ model: draft });
  assert.equal(draft.getString('scheduled_at'), '2026-12-01 00:00:00.000Z', '草稿排期必须保留');
});
