/// <reference path="../pb_data/types.d.ts" />

// 2026-12-17 Gemini Agent 远程受限接口配套迁移：
//   1. 创建私有集合 agent_tokens（所有原生 CRUD Rule 为 null，仅限服务端 hook 访问）；
//   2. 在 settings 表初始化全局总开关 agent_api_enabled = false（Fail-Closed）；
//   3. 在 security_rate_policies 表插入 agent_auth_fail_ip / agent_api_read / agent_api_write，
//      与 pb_hooks/lib/security_policy_store.js 的 DEFAULTS / BOUNDS 保持严格一致。
//
// 约束：禁用原生数组高阶方法（forEach/map/filter/includes 等），仅使用基础 for 循环。

migrate((db) => {
  const dao = new Dao(db);

  function findCollection(name) {
    try { return dao.findCollectionByNameOrId(name); } catch (_) { return null; }
  }

  function ensureField(collection, field) {
    try {
      const existing = collection.schema.getFieldByName(field.name);
      if (existing && existing.id) {
        field.id = existing.id;
      }
    } catch (_) {}
    collection.schema.addField(new SchemaField(field));
  }

  // 1. agent_tokens 私有集合
  const usersCol = findCollection('users');
  if (!usersCol) throw new Error('users collection is required before agent_tokens migration');

  let tokensCol = findCollection('agent_tokens');
  if (!tokensCol) {
    tokensCol = new Collection({
      name: 'agent_tokens',
      type: 'base',
      system: false,
      schema: [],
    });
  }

  ensureField(tokensCol, {
    name: 'owner',
    type: 'relation',
    required: true,
    options: {
      collectionId: usersCol.id,
      cascadeDelete: true,
      minSelect: null,
      maxSelect: 1,
      displayFields: ['name', 'email'],
    },
  });
  ensureField(tokensCol, { name: 'label', type: 'text', required: true, options: { min: 1, max: 64, pattern: '' } });
  ensureField(tokensCol, { name: 'selector', type: 'text', required: true, options: { min: 24, max: 24, pattern: '' } });
  ensureField(tokensCol, { name: 'secret_hmac', type: 'text', required: true, options: { min: 64, max: 128, pattern: '' } });
  ensureField(tokensCol, { name: 'scopes', type: 'json', required: true, options: { maxSize: 4096 } });
  ensureField(tokensCol, { name: 'allowed_ips', type: 'json', required: false, options: { maxSize: 8192 } });
  ensureField(tokensCol, { name: 'expires_at', type: 'text', required: true, options: { min: 1, max: 64, pattern: '' } });
  ensureField(tokensCol, { name: 'revoked_at', type: 'text', required: false, options: { min: null, max: 64, pattern: '' } });
  ensureField(tokensCol, { name: 'last_used_at', type: 'text', required: false, options: { min: null, max: 64, pattern: '' } });
  ensureField(tokensCol, { name: 'last_used_ip', type: 'text', required: false, options: { min: null, max: 64, pattern: '' } });

  // 所有原生 API Rule 设为 null，彻底杜绝经 /api/collections/agent_tokens/* 访问
  tokensCol.listRule = null;
  tokensCol.viewRule = null;
  tokensCol.createRule = null;
  tokensCol.updateRule = null;
  tokensCol.deleteRule = null;
  tokensCol.indexes = [
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_tokens_selector ON agent_tokens(selector)',
    'CREATE INDEX IF NOT EXISTS idx_agent_tokens_owner ON agent_tokens(owner)',
    'CREATE INDEX IF NOT EXISTS idx_agent_tokens_revoked_at ON agent_tokens(revoked_at)',
  ];
  dao.saveCollection(tokensCol);

  // 2. settings 全局熔断开关（默认关闭，Fail-Closed）
  const settingsCol = findCollection('settings');
  if (settingsCol) {
    let hasToggle = false;
    try {
      const existingSetting = dao.findFirstRecordByFilter('settings', 'key = {:key}', { key: 'agent_api_enabled' });
      if (existingSetting) hasToggle = true;
    } catch (_) {}
    if (!hasToggle) {
      const rec = new Record(settingsCol);
      rec.set('key', 'agent_api_enabled');
      rec.set('value', false);
      rec.set('description', '是否启用 Gemini Agent 远程受限接口（全局熔断开关，默认关闭）');
      dao.saveRecord(rec);
    }
  }

  // 3. security_rate_policies 三条 Agent 限流策略（与 security_policy_store.js 严格同步）
  const policyCollection = findCollection('security_rate_policies');
  if (!policyCollection) throw new Error('security_rate_policies is required before agent rate policy migration');

  const policyRows = dao.findRecordsByFilter('security_rate_policies', 'id != ""', 'key', 300, 0);
  if (!policyRows.length) throw new Error('security rate policy set is empty');

  const defaults = {
    agent_auth_fail_ip: [10, 900],
    agent_api_read: [60, 60],
    agent_api_write: [20, 60],
  };
  const newKeys = Object.keys(defaults);

  let sharedVersion = null;
  for (let i = 0; i < policyRows.length; i++) {
    const key = String(policyRows[i].get('key') || '');
    let isNewKey = false;
    for (let n = 0; n < newKeys.length; n++) {
      if (newKeys[n] === key) isNewKey = true;
    }
    if (isNewKey) throw new Error(key + ' policy already exists');

    const rowVersion = Number(policyRows[i].get('version'));
    if (!Number.isSafeInteger(rowVersion) || rowVersion < 1) {
      throw new Error('security rate policy version is invalid');
    }
    if (sharedVersion !== null && sharedVersion !== rowVersion) {
      throw new Error('security rate policy versions are inconsistent');
    }
    sharedVersion = rowVersion;
  }
  if (sharedVersion === null) throw new Error('security rate policy version is unavailable');

  const now = new Date().toISOString();
  for (let k = 0; k < newKeys.length; k++) {
    const record = new Record(policyCollection);
    record.set('key', newKeys[k]);
    record.set('limit', defaults[newKeys[k]][0]);
    record.set('window_seconds', defaults[newKeys[k]][1]);
    record.set('version', sharedVersion);
    record.set('updated_by', 'migration');
    record.set('updated_at', now);
    dao.saveRecord(record);
  }
  console.log('[agent-api] created agent_tokens + agent_api_enabled=false + 3 rate policies (version ' + sharedVersion + ')');
}, (db) => {
  const dao = new Dao(db);
  const keys = ['agent_auth_fail_ip', 'agent_api_read', 'agent_api_write'];
  for (let i = 0; i < keys.length; i++) {
    try {
      const rows = dao.findRecordsByFilter(
        'security_rate_policies', 'key = {:key}', '', 10, 0, { key: keys[i] },
      );
      for (let j = 0; j < rows.length; j++) dao.deleteRecord(rows[j]);
    } catch (_) {}
  }
  try {
    const settingsRows = dao.findRecordsByFilter(
      'settings', 'key = {:key}', '', 5, 0, { key: 'agent_api_enabled' },
    );
    for (let s = 0; s < settingsRows.length; s++) dao.deleteRecord(settingsRows[s]);
  } catch (_) {}
  try {
    const col = dao.findCollectionByNameOrId('agent_tokens');
    if (col) dao.deleteCollection(col);
  } catch (_) {}
});
