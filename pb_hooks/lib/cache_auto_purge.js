'use strict';

// 文章变更自动触发阿里云 ESA 边缘缓存刷新（非阻塞、失败不影响发文/编辑/删除）。
// 复用现有 cache_esa_config.js 与 cache_esa_gateway.js（PB -> admin-auth /internal/esa/purge）。

var esaConfig = require('./cache_esa_config.js');
var esaGateway = require('./cache_esa_gateway.js');

var TASKS_COLLECTION = 'esa_purge_tasks';

function stringField(record, name) {
  if (!record) return '';
  try {
    if (typeof record.getString === 'function') return String(record.getString(name) || '').trim();
    if (typeof record.get === 'function') return String(record.get(name) || '').trim();
  } catch (_) {}
  return '';
}

function publicOrigin(siteUrl) {
  var raw = String(siteUrl != null ? siteUrl : ($os.getenv('PUBLIC_SITE_URL') || '')).trim();
  if (!raw) raw = 'https://hlydwz.com';
  var match = /^https:\/\/([^\/:?#\s]+)(?::([0-9]{1,5}))?(?:\/.*)?$/i.exec(raw);
  if (!match) return '';
  var host = match[1].toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return '';
  return 'https://' + host + (match[2] ? ':' + match[2] : '');
}

// 构造文章变更涉及的 ESA file 刷新 URL（同时包含无斜杠与带斜杠形式，避免精确匹配漏刷）
function buildPostPurgeUrls(slugs, siteUrl) {
  var origin = publicOrigin(siteUrl);
  if (!origin) return [];
  var base = [
    origin + '/',
    origin + '/posts',
    origin + '/posts/',
    origin + '/tags',
    origin + '/tags/',
    origin + '/archive',
    origin + '/archive/',
    origin + '/feed.xml',
    origin + '/sitemap-index.xml',
    origin + '/sitemap-posts.xml',
  ];
  var seen = {};
  var urls = [];
  function push(url) {
    if (!url || seen[url]) return;
    seen[url] = true;
    urls.push(url);
  }
  for (var i = 0; i < base.length; i++) push(base[i]);
  if (Array.isArray(slugs)) {
    for (var j = 0; j < slugs.length; j++) {
      var slug = String(slugs[j] || '').trim();
      if (!slug) continue;
      push(origin + '/posts/' + encodeURIComponent(slug));
    }
  }
  return urls;
}

// 仅当文章本身公开或状态跨越 published 边界时返回需要刷新的 slug 列表；草稿内部修改返回 null（不刷）。
function extractPurgeSlugs(eventKind, currentRecord, previousRecord) {
  var curStatus = stringField(currentRecord, 'status');
  var curSlug = stringField(currentRecord, 'slug') || stringField(currentRecord, 'id');
  if (eventKind === 'create' || eventKind === 'delete') {
    if (curStatus !== 'published') return null;
    return curSlug ? [curSlug] : [];
  }
  if (eventKind === 'update') {
    var prevStatus = stringField(previousRecord, 'status');
    var prevSlug = stringField(previousRecord, 'slug') || stringField(previousRecord, 'id');
    if (curStatus !== 'published' && prevStatus !== 'published') return null;
    var out = [];
    if (prevSlug) out.push(prevSlug);
    if (curSlug && curSlug !== prevSlug) out.push(curSlug);
    return out;
  }
  return null;
}

function recordTask(dao, fields) {
  try {
    if (!dao || typeof dao.findCollectionByNameOrId !== 'function') return;
    var col = dao.findCollectionByNameOrId(TASKS_COLLECTION);
    var rec = new Record(col);
    rec.set('task_id', String(fields.taskId || ''));
    rec.set('type', 'file');
    rec.set('content', fields.urls || []);
    rec.set('status', String(fields.status || 'submitted'));
    rec.set('message', String(fields.message || '').slice(0, 512));
    rec.set('created_by', String(fields.source || 'auto:post').slice(0, 64));
    dao.saveRecord(rec);
  } catch (_) {}
}

function purgePosts(slugs, options) {
  var opts = options || {};
  var source = String(opts.source || 'auto:post');
  var envGet = typeof opts.getenv === 'function'
    ? opts.getenv
    : function (name) { return String($os.getenv(name) || ''); };

  if (envGet('ESA_AUTO_PURGE_ENABLED').trim().toLowerCase() === 'false') {
    return { status: 'skipped', reason: 'disabled' };
  }
  if (!envGet('MAIL_GATEWAY_INTERNAL_URL').trim()) {
    return { status: 'skipped', reason: 'no_gateway_url' };
  }

  var urls = buildPostPurgeUrls(slugs, opts.siteUrl != null ? opts.siteUrl : envGet('PUBLIC_SITE_URL'));
  if (!urls.length) {
    return { status: 'skipped', reason: 'no_public_origin' };
  }

  var dao = opts.dao || (typeof $app !== 'undefined' && $app && typeof $app.dao === 'function' ? $app.dao() : null);
  var resolveConfig = typeof opts.resolveConfig === 'function'
    ? opts.resolveConfig
    : function () { return dao ? (esaConfig.resolve(dao) || null) : null; };
  var gatewayPurge = typeof opts.gatewayPurge === 'function'
    ? opts.gatewayPurge
    : function (creds, type, list) { return esaGateway.purge(creds, type, list); };
  var saveTask = typeof opts.recordTask === 'function'
    ? opts.recordTask
    : function (fields) { recordTask(dao, fields); };

  try {
    var credentials = resolveConfig();
    var result = gatewayPurge(credentials, 'file', urls);
    var taskId = String(result && result.taskId || '');
    saveTask({ taskId: taskId, urls: urls, status: 'submitted', message: '', source: source });
    console.log('[esa-auto-purge] source=' + source + ' status=submitted urls=' + urls.length + ' taskId=' + taskId);
    return { status: 'submitted', taskId: taskId, urls: urls };
  } catch (err) {
    var code = String(err && err.code || 'ESA_UPSTREAM_ERROR');
    saveTask({ taskId: '', urls: urls, status: 'rejected', message: code, source: source });
    console.error('[esa-auto-purge] source=' + source + ' status=failed code=' + code + ' urls=' + urls.length);
    return { status: 'failed', code: code, urls: urls };
  }
}

function handlePostRequest(eventKind, record) {
  try {
    if (!record) return { status: 'skipped', reason: 'no_record' };
    var previous = null;
    if (eventKind === 'update' && typeof record.originalCopy === 'function') {
      try { previous = record.originalCopy(); } catch (_) { previous = null; }
    }
    var slugs = extractPurgeSlugs(eventKind, record, previous);
    if (slugs === null) return { status: 'skipped', reason: 'not_published' };
    return purgePosts(slugs, { source: 'auto:post_' + eventKind });
  } catch (err) {
    console.error('[esa-auto-purge] source=auto:post_' + eventKind + ' status=error');
    return { status: 'failed', code: 'INTERNAL_ERROR' };
  }
}

module.exports = {
  publicOrigin: publicOrigin,
  buildPostPurgeUrls: buildPostPurgeUrls,
  extractPurgeSlugs: extractPurgeSlugs,
  purgePosts: purgePosts,
  handlePostRequest: handlePostRequest,
};
