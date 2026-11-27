/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// 2026-11-27 渗透测试 F22 / F25 加固：
// 1. guestbook_messages.createRule 与 comment_reports.createRule 收紧为已登录用户（@request.auth.id != ""）；
// 2. guestbook_messages.status 允许 'pending'（默认审核态），listRule/viewRule 放行管理员查看待审记录；
// 3. down 迁移提供真实回滚路径（符合 AGENTS.md 与 R9 要求，不使用原生数组方法）。
migrate((db) => {
  const dao = new Dao(db);
  const AUTH_ONLY_RULE = '@request.auth.id != ""';
  const ADMIN_OR_SHOW_RULE = 'status = "show" || @request.auth.role = "admin" || @request.auth.role = "super_admin"';

  let messages = null;
  try {
    messages = dao.findCollectionByNameOrId('guestbook_messages');
  } catch (_) {
    messages = null;
  }
  if (messages) {
    messages.createRule = AUTH_ONLY_RULE;
    messages.listRule = ADMIN_OR_SHOW_RULE;
    messages.viewRule = ADMIN_OR_SHOW_RULE;
    const statusField = messages.schema.getFieldByName('status');
    if (statusField && statusField.options) {
      statusField.options.values = ['show', 'hidden', 'pending'];
    }
    dao.saveCollection(messages);
  }

  let reports = null;
  try {
    reports = dao.findCollectionByNameOrId('comment_reports');
  } catch (_) {
    reports = null;
  }
  if (reports) {
    reports.createRule = AUTH_ONLY_RULE;
    dao.saveCollection(reports);
  }
}, (db) => {
  const dao = new Dao(db);

  let messages = null;
  try {
    messages = dao.findCollectionByNameOrId('guestbook_messages');
  } catch (_) {
    messages = null;
  }
  if (messages) {
    messages.createRule = '';
    messages.listRule = 'status = "show"';
    messages.viewRule = 'status = "show"';
    const statusField = messages.schema.getFieldByName('status');
    if (statusField && statusField.options) {
      statusField.options.values = ['show', 'hidden'];
    }
    dao.saveCollection(messages);
  }

  let reports = null;
  try {
    reports = dao.findCollectionByNameOrId('comment_reports');
  } catch (_) {
    reports = null;
  }
  if (reports) {
    reports.createRule = '';
    dao.saveCollection(reports);
  }
});
