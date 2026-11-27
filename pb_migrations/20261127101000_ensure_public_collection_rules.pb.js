/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// 2026-11-27 渗透测试 F21 兜底加固：
// 显式重申并固化 posts（仅 published 对匿名可见）与 settings（仅公开白名单键对匿名可见）规则，
// 防止线上手工改表或旧环境漂移导致集合 listRule 放开全表。
migrate((db) => {
  const dao = new Dao(db);
  const ADMIN_RULE = '@request.auth.role = "admin" || @request.auth.role = "super_admin"';
  const SUPER_ADMIN_RULE = '@request.auth.role = "super_admin"';
  const PUBLIC_SETTINGS_RULE =
    'key = "site_title" || key = "site_description" || key = "site_logo" || key = "posts_per_page" || key = "enable_comments" || key = "comment_moderation" || key = "debug_protection_enabled" || key = "feature_flags"';

  let posts = null;
  try {
    posts = dao.findCollectionByNameOrId('posts');
  } catch (_) {
    posts = null;
  }
  if (posts) {
    const postReadRule = 'status = "published" || ' + ADMIN_RULE + ' || (@request.auth.role = "author" && author.id = @request.auth.id)';
    posts.listRule = postReadRule;
    posts.viewRule = postReadRule;
    dao.saveCollection(posts);
  }

  let settings = null;
  try {
    settings = dao.findCollectionByNameOrId('settings');
  } catch (_) {
    settings = null;
  }
  if (settings) {
    settings.listRule = '(' + PUBLIC_SETTINGS_RULE + ') || ' + SUPER_ADMIN_RULE;
    settings.viewRule = '(' + PUBLIC_SETTINGS_RULE + ') || ' + SUPER_ADMIN_RULE;
    dao.saveCollection(settings);
  }
}, (db) => {
  // down：恢复与 20260724090000 等价的基线规则
  const dao = new Dao(db);
  const SUPER_ADMIN_RULE = '@request.auth.role = "super_admin"';
  const PUBLIC_SETTINGS_RULE =
    'key = "site_title" || key = "site_description" || key = "site_logo" || key = "posts_per_page" || key = "enable_comments" || key = "comment_moderation" || key = "debug_protection_enabled" || key = "feature_flags"';

  let settings = null;
  try {
    settings = dao.findCollectionByNameOrId('settings');
  } catch (_) {
    settings = null;
  }
  if (settings) {
    settings.listRule = '(' + PUBLIC_SETTINGS_RULE + ') || ' + SUPER_ADMIN_RULE;
    settings.viewRule = '(' + PUBLIC_SETTINGS_RULE + ') || ' + SUPER_ADMIN_RULE;
    dao.saveCollection(settings);
  }
});
