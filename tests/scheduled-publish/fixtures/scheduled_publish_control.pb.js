// A2 测试夹具（不随 pb_hooks 部署）：把被测钩子的导出函数暴露给隔离实例。
//
// 只在 tests/scheduled-publish/ 的临时实例里追加进 pb_hooks 副本；
// 仓库 pb_hooks/ 不包含本文件。两个路由都要求 admin/record 认证，
// 避免临时实例被同机其他进程误用。
//
// 说明：PB 0.22.48 的 routerAdd 回调在请求级 runtime 重新 eval，
// 访问不到本文件的闭包，因此回调内用 require 取被测实现（与生产 cron 相同路径）。

routerAdd('POST', '/api/test/scheduled-publish/run', function (c) {
  var info = $apis.requestInfo(c);
  var body = (info && info.data) || {};
  var options = {};
  if (body && body.now !== undefined && body.now !== null) options.now = body.now;
  var summary = require(__hooks + '/scheduled_publish.pb.js').runScheduledPublish(options);
  return c.json(200, summary);
}, $apis.requireAdminOrRecordAuth());

// 造一个 author 账号（posts.author 自 20260703100000 起必填；公开 API 只允许自注册 reader，
// 因此测试装置用内部 DAO 写入，与 A1 的账号夹具同构）。
routerAdd('POST', '/api/test/scheduled-publish/seed-author', function (c) {
  var info = $apis.requestInfo(c);
  var body = (info && info.data) || {};
  var email = String(body.email || '').trim().toLowerCase();
  var password = String(body.password || '');
  if (!email || !password) return c.json(400, { ok: false, error: 'INVALID_REQUEST' });

  var dao = $app.dao();
  var collection = dao.findCollectionByNameOrId('users');
  var record = null;
  try {
    record = dao.findFirstRecordByFilter('users', 'email = {:email}', { email: email });
  } catch (_) {
    record = null;
  }
  if (!record) record = new Record(collection);
  record.set('email', email);
  record.set('name', 'A2 Author');
  record.set('username', 'seed_' + $security.randomString(10).toLowerCase());
  record.set('role', 'author');
  record.set('verified', true);
  record.setPassword(password);
  try { record.refreshTokenKey(); } catch (_) {}
  dao.saveRecord(record);

  return c.json(200, {
    ok: true,
    id: record.id,
    email: String(record.get('email') || ''),
    role: String(record.get('role') || ''),
    verified: !!record.getBool('verified'),
  });
}, $apis.requireAdminOrRecordAuth());

// 模拟 AI 发文等「绕过请求钩子、直接走 DAO」的内部写路径。
routerAdd('POST', '/api/test/scheduled-publish/dao-write', function (c) {
  var info = $apis.requestInfo(c);
  var body = (info && info.data) || {};
  var dao = $app.dao();
  var record = dao.findRecordById('posts', String(body.id || ''));
  if (body.status !== undefined && body.status !== null) record.set('status', String(body.status));
  if (body.scheduled_at !== undefined && body.scheduled_at !== null) record.set('scheduled_at', String(body.scheduled_at));
  if (body.published_at !== undefined && body.published_at !== null) record.set('published_at', String(body.published_at));
  dao.saveRecord(record);
  var stored = dao.findRecordById('posts', record.id);
  return c.json(200, {
    id: stored.id,
    status: String(stored.getString('status') || ''),
    published_at: String(stored.getString('published_at') || ''),
    scheduled_at: String(stored.getString('scheduled_at') || ''),
  });
}, $apis.requireAdminOrRecordAuth());
