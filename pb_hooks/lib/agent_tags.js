'use strict';

// Gemini Agent 标签受限管理模块（无硬删除能力）。
//   - GET   /api/agent/v1/tags      任意有效 Token 可读，附已发布/总文章计数
//   - POST  /api/agent/v1/tags      需要 tags:write
//   - PATCH /api/agent/v1/tags/:id  需要 tags:write

var auth = require('./agent_auth.js');
var requestBody = require('./request_body.js');

var SLUG_PATTERN = /^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff_-]*$/;
var MAX_NAME_LEN = 50;
var MAX_SLUG_LEN = 64;
var MAX_DESC_LEN = 300;

function readJsonBody(c) {
  var body = requestBody.readRequestBody(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw auth.apiError(400, 'INVALID_REQUEST');
  }
  return body;
}

function normalizeTagSlug(raw, fallbackName) {
  var src = String(raw || '').trim();
  if (!src) src = String(fallbackName || '').trim();
  var slug = src
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, MAX_SLUG_LEN);
  if (!slug || !SLUG_PATTERN.test(slug)) {
    throw auth.apiError(400, 'INVALID_SLUG');
  }
  return slug;
}

function assertTagUnique(dao, name, slug, excludeId) {
  var bySlug = null;
  try {
    bySlug = dao.findFirstRecordByFilter('tags', 'slug = {:slug}', { slug: slug });
  } catch (_) {
    bySlug = null;
  }
  if (bySlug && bySlug.id !== excludeId) throw auth.apiError(409, 'TAG_CONFLICT');

  var byName = null;
  try {
    byName = dao.findFirstRecordByFilter('tags', 'name = {:name}', { name: name });
  } catch (_) {
    byName = null;
  }
  if (byName && byName.id !== excludeId) throw auth.apiError(409, 'TAG_CONFLICT');
}

function listTags(c) {
  auth.authenticateAgent(c, { kind: 'read' });
  var dao = $app.dao();

  var rows = arrayOf(new DynamicModel({
    id: '',
    name: '',
    slug: '',
    description: '',
    created: '',
    updated: '',
    post_count: 0,
    total_post_count: 0,
  }));

  dao.db().newQuery(
    'SELECT t.id AS id, t.name AS name, t.slug AS slug, t.description AS description, ' +
    '       t.created AS created, t.updated AS updated, ' +
    "       SUM(CASE WHEN p.status = 'published' THEN 1 ELSE 0 END) AS post_count, " +
    '       COUNT(p.id) AS total_post_count ' +
    'FROM tags AS t ' +
    'LEFT JOIN post_tags AS pt ON pt.tag_id = t.id ' +
    'LEFT JOIN posts AS p ON p.id = pt.post_id ' +
    'GROUP BY t.id ' +
    'ORDER BY t.name ASC',
  ).all(rows);

  var items = [];
  for (var i = 0; i < rows.length; i++) {
    items.push({
      id: String(rows[i].id || ''),
      name: String(rows[i].name || ''),
      slug: String(rows[i].slug || ''),
      description: String(rows[i].description || ''),
      post_count: Number(rows[i].post_count || 0),
      total_post_count: Number(rows[i].total_post_count || 0),
      created: String(rows[i].created || ''),
      updated: String(rows[i].updated || ''),
    });
  }

  return c.json(200, { items: items, totalItems: items.length });
}

function createTag(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'tags:write', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();

  var name = String(body.name == null ? '' : body.name).trim();
  if (!name || name.length > MAX_NAME_LEN) throw auth.apiError(400, 'INVALID_TAG_NAME');

  var slug = body.slug != null && String(body.slug).trim() !== ''
    ? normalizeTagSlug(body.slug, '')
    : normalizeTagSlug('', name);
  var description = String(body.description == null ? '' : body.description).trim();
  if (description.length > MAX_DESC_LEN) throw auth.apiError(400, 'INVALID_TAG_DESCRIPTION');

  var createdId = '';
  dao.runInTransaction(function (txDao) {
    assertTagUnique(txDao, name, slug, '');
    var col = txDao.findCollectionByNameOrId('tags');
    var rec = new Record(col);
    rec.set('name', name);
    rec.set('slug', slug);
    rec.set('description', description);
    txDao.saveRecord(rec);
    createdId = rec.id;
  });

  var fresh = dao.findRecordById('tags', createdId);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_create_tags',
    targetCollection: 'tags',
    targetId: createdId,
    summary: 'create tag: ' + name + ' (' + slug + ')',
  });

  return c.json(201, {
    id: fresh.id,
    name: String(fresh.getString('name') || ''),
    slug: String(fresh.getString('slug') || ''),
    description: String(fresh.getString('description') || ''),
    post_count: 0,
    total_post_count: 0,
    created: String(fresh.getString('created') || ''),
    updated: String(fresh.getString('updated') || ''),
  });
}

function updateTag(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'tags:write', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var id = String(c.pathParam('id') || '').trim();
  if (!id) throw auth.apiError(404, 'TAG_NOT_FOUND');

  var existing = null;
  try { existing = dao.findRecordById('tags', id); } catch (_) { existing = null; }
  if (!existing) throw auth.apiError(404, 'TAG_NOT_FOUND');

  var nextName = Object.prototype.hasOwnProperty.call(body, 'name')
    ? String(body.name == null ? '' : body.name).trim()
    : String(existing.getString('name') || '');
  if (!nextName || nextName.length > MAX_NAME_LEN) throw auth.apiError(400, 'INVALID_TAG_NAME');

  var nextSlug = Object.prototype.hasOwnProperty.call(body, 'slug')
    ? normalizeTagSlug(body.slug, '')
    : String(existing.getString('slug') || '');

  var nextDescription = Object.prototype.hasOwnProperty.call(body, 'description')
    ? String(body.description == null ? '' : body.description).trim()
    : String(existing.getString('description') || '');
  if (nextDescription.length > MAX_DESC_LEN) throw auth.apiError(400, 'INVALID_TAG_DESCRIPTION');

  dao.runInTransaction(function (txDao) {
    assertTagUnique(txDao, nextName, nextSlug, id);
    var rec = txDao.findRecordById('tags', id);
    rec.set('name', nextName);
    rec.set('slug', nextSlug);
    rec.set('description', nextDescription);
    txDao.saveRecord(rec);
  });

  var fresh = dao.findRecordById('tags', id);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_update_tags',
    targetCollection: 'tags',
    targetId: id,
    summary: 'update tag: ' + nextName + ' (' + nextSlug + ')',
  });

  return c.json(200, {
    id: fresh.id,
    name: String(fresh.getString('name') || ''),
    slug: String(fresh.getString('slug') || ''),
    description: String(fresh.getString('description') || ''),
    created: String(fresh.getString('created') || ''),
    updated: String(fresh.getString('updated') || ''),
  });
}

module.exports = {
  listTags: listTags,
  createTag: createTag,
  updateTag: updateTag,
};
