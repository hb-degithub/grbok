'use strict';

// Gemini Agent 文章受限管理模块（无硬删除能力）。
//
// 安全与一致性保障：
//   - 强制锁定 author = token.owner、views/likes 不可篡改、cover 不可覆盖
//   - PATCH 修改 title/excerpt/content 前自动在同一事务写入 post_versions 快照
//   - 同一事务同步 post_tags 关联（拒绝不存在的 tag）
//   - 涉及 published 状态或跨发布边界的变更自动非阻塞触发 ESA 边缘缓存刷新

var auth = require('./agent_auth.js');
var requestBody = require('./request_body.js');
var cachePurge = require('./cache_auto_purge.js');

var VALID_STATUSES = ['draft', 'published', 'archived'];
var SLUG_PATTERN = /^[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff_-]*$/;
var MAX_TITLE_LEN = 160;
var MAX_EXCERPT_LEN = 500;
var MAX_SLUG_LEN = 120;
var MAX_CONTENT_LEN = 1500000;
var MAX_SEO_TITLE_LEN = 160;
var MAX_SEO_DESC_LEN = 320;
var MAX_SEO_KW_LEN = 250;
var MAX_PER_PAGE = 50;
var MAX_TAGS_PER_POST = 20;

function readJsonBody(c) {
  var body = requestBody.readRequestBody(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw auth.apiError(400, 'INVALID_REQUEST');
  }
  return body;
}

function readIntParam(c, name, fallback, min, max) {
  var raw = String(c.queryParam(name) || '').trim();
  if (!raw) return fallback;
  var n = parseInt(raw, 10);
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeSlug(raw, fallbackTitle) {
  var source = String(raw || '').trim();
  if (!source) source = String(fallbackTitle || '').trim();
  var normalized = source
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, MAX_SLUG_LEN);
  if (!normalized || !SLUG_PATTERN.test(normalized)) {
    return 'post-' + $security.randomStringWithAlphabet(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
  }
  return normalized;
}

function validateExplicitSlug(raw) {
  var s = String(raw || '').trim();
  if (!s || s.length > MAX_SLUG_LEN || !SLUG_PATTERN.test(s)) {
    throw auth.apiError(400, 'INVALID_SLUG');
  }
  return s;
}

function validateScheduledAt(raw, status) {
  if (raw == null || raw === '') return '';
  if (status !== 'draft') {
    throw auth.apiError(400, 'SCHEDULED_AT_REQUIRES_DRAFT');
  }
  var str = String(raw).trim();
  var ms = Date.parse(str);
  if (!isFinite(ms)) {
    throw auth.apiError(400, 'INVALID_SCHEDULED_AT');
  }
  return new Date(ms).toISOString();
}

function findPostByIdOrSlug(dao, idOrSlug) {
  var key = String(idOrSlug || '').trim();
  if (!key || key.length > MAX_SLUG_LEN) return null;
  try {
    return dao.findRecordById('posts', key);
  } catch (_) {}
  try {
    return dao.findFirstRecordByFilter('posts', 'slug = {:slug}', { slug: key });
  } catch (_) {}
  return null;
}

function assertSlugUnique(dao, slug, excludeId) {
  var existing = null;
  try {
    existing = dao.findFirstRecordByFilter('posts', 'slug = {:slug}', { slug: slug });
  } catch (_) {
    existing = null;
  }
  if (existing && existing.id !== excludeId) {
    throw auth.apiError(409, 'SLUG_CONFLICT');
  }
}

function resolveTagIds(dao, body) {
  var hasTagIds = Object.prototype.hasOwnProperty.call(body, 'tag_ids');
  var hasTagSlugs = Object.prototype.hasOwnProperty.call(body, 'tag_slugs');
  if (!hasTagIds && !hasTagSlugs) return null;

  var resolved = [];
  var seen = {};

  function addTagRecord(rec) {
    if (!rec || !rec.id || seen[rec.id]) return;
    seen[rec.id] = true;
    resolved.push(rec.id);
  }

  if (hasTagIds) {
    if (!Array.isArray(body.tag_ids) || body.tag_ids.length > MAX_TAGS_PER_POST) {
      throw auth.apiError(400, 'INVALID_TAG');
    }
    for (var i = 0; i < body.tag_ids.length; i++) {
      var tid = String(body.tag_ids[i] || '').trim();
      if (!tid) throw auth.apiError(400, 'INVALID_TAG');
      var recById = null;
      try { recById = dao.findRecordById('tags', tid); } catch (_) { recById = null; }
      if (!recById) throw auth.apiError(400, 'INVALID_TAG');
      addTagRecord(recById);
    }
  }

  if (hasTagSlugs) {
    if (!Array.isArray(body.tag_slugs) || body.tag_slugs.length > MAX_TAGS_PER_POST) {
      throw auth.apiError(400, 'INVALID_TAG');
    }
    for (var j = 0; j < body.tag_slugs.length; j++) {
      var tslug = String(body.tag_slugs[j] || '').trim();
      if (!tslug) throw auth.apiError(400, 'INVALID_TAG');
      var recBySlug = null;
      try {
        recBySlug = dao.findFirstRecordByFilter('tags', 'slug = {:slug}', { slug: tslug });
      } catch (_) {
        recBySlug = null;
      }
      if (!recBySlug) throw auth.apiError(400, 'INVALID_TAG');
      addTagRecord(recBySlug);
    }
  }

  if (resolved.length > MAX_TAGS_PER_POST) {
    throw auth.apiError(400, 'INVALID_TAG');
  }
  return resolved;
}

function syncPostTags(txDao, postId, tagIds) {
  if (tagIds === null) return;
  var existing = [];
  try {
    existing = txDao.findRecordsByFilter('post_tags', 'post_id = {:postId}', '', 200, 0, { postId: postId });
  } catch (_) {
    existing = [];
  }
  var desired = {};
  for (var i = 0; i < tagIds.length; i++) desired[tagIds[i]] = true;

  var kept = {};
  for (var j = 0; j < existing.length; j++) {
    var rel = existing[j];
    var tid = String(rel.getString('tag_id') || '');
    if (!desired[tid] || kept[tid]) {
      txDao.deleteRecord(rel);
    } else {
      kept[tid] = true;
    }
  }

  var postTagsCol = txDao.findCollectionByNameOrId('post_tags');
  for (var k = 0; k < tagIds.length; k++) {
    if (kept[tagIds[k]]) continue;
    var link = new Record(postTagsCol);
    link.set('post_id', postId);
    link.set('tag_id', tagIds[k]);
    txDao.saveRecord(link);
  }
}

function loadTagsForPosts(dao, postIds) {
  var map = {};
  if (!postIds || postIds.length === 0) return map;
  var placeholders = [];
  var params = {};
  for (var i = 0; i < postIds.length; i++) {
    var k = 'p' + i;
    placeholders.push('{:' + k + '}');
    params[k] = postIds[i];
    map[postIds[i]] = [];
  }
  var rows = arrayOf(new DynamicModel({
    post_id: '',
    tag_id: '',
    name: '',
    slug: '',
  }));
  try {
    dao.db().newQuery(
      'SELECT pt.post_id AS post_id, t.id AS tag_id, t.name AS name, t.slug AS slug ' +
      'FROM post_tags AS pt INNER JOIN tags AS t ON t.id = pt.tag_id ' +
      'WHERE pt.post_id IN (' + placeholders.join(', ') + ') ' +
      'ORDER BY t.name ASC',
    ).bind(params).all(rows);
  } catch (_) {
    return map;
  }
  for (var r = 0; r < rows.length; r++) {
    var pid = String(rows[r].post_id || '');
    if (!map[pid]) map[pid] = [];
    map[pid].push({
      id: String(rows[r].tag_id || ''),
      name: String(rows[r].name || ''),
      slug: String(rows[r].slug || ''),
    });
  }
  return map;
}

function formatPost(record, tags, includeContent) {
  var content = String(record.getString('content') || '');
  var dto = {
    id: record.id,
    title: String(record.getString('title') || ''),
    slug: String(record.getString('slug') || ''),
    excerpt: String(record.getString('excerpt') || ''),
    status: String(record.getString('status') || 'draft'),
    author: String(record.getString('author') || ''),
    published_at: String(record.getString('published_at') || ''),
    scheduled_at: String(record.getString('scheduled_at') || ''),
    is_pinned: !!record.getBool('is_pinned'),
    is_featured: !!record.getBool('is_featured'),
    seo_title: String(record.getString('seo_title') || ''),
    seo_description: String(record.getString('seo_description') || ''),
    seo_keywords: String(record.getString('seo_keywords') || ''),
    views: Number(record.getInt('views') || 0),
    likes: Number(record.getInt('likes') || 0),
    content_length: content.length,
    tags: tags || [],
    created: String(record.getString('created') || ''),
    updated: String(record.getString('updated') || ''),
  };
  if (includeContent) {
    dto.content = content;
  }
  return dto;
}

function purgePostSafely(kind, currentSnapshot, previousSnapshot) {
  try {
    var cur = {
      getString: function (f) { return String(currentSnapshot[f] || ''); },
    };
    var prev = previousSnapshot ? {
      getString: function (f) { return String(previousSnapshot[f] || ''); },
    } : null;
    var slugs = cachePurge.extractPurgeSlugs(kind, cur, prev);
    if (slugs !== null) {
      cachePurge.purgePosts(slugs, { source: 'agent:post_' + kind });
    }
  } catch (_) {
    // 非阻塞，绝不影响接口返回
  }
}

function listPosts(c) {
  auth.authenticateAgent(c, { requiredScope: 'posts:read', kind: 'read' });
  var dao = $app.dao();

  var page = readIntParam(c, 'page', 1, 1, 10000);
  var perPage = readIntParam(c, 'perPage', 20, 1, MAX_PER_PAGE);
  var status = String(c.queryParam('status') || '').trim();
  var tag = String(c.queryParam('tag') || '').trim();
  var q = String(c.queryParam('q') || '').trim().slice(0, 100);
  var includeContentRaw = String(c.queryParam('includeContent') || '').trim().toLowerCase();
  var includeContent = includeContentRaw === '1' || includeContentRaw === 'true';

  if (status && VALID_STATUSES.indexOf(status) === -1) {
    throw auth.apiError(400, 'INVALID_STATUS');
  }

  var where = ['1 = 1'];
  var params = {};

  if (status) {
    where.push('p.status = {:status}');
    params.status = status;
  }
  if (q) {
    where.push('(p.title LIKE {:q} OR p.excerpt LIKE {:q} OR p.slug LIKE {:q})');
    params.q = '%' + q + '%';
  }
  if (tag) {
    where.push(
      'EXISTS (SELECT 1 FROM post_tags AS pt INNER JOIN tags AS t ON t.id = pt.tag_id ' +
      'WHERE pt.post_id = p.id AND (t.id = {:tag} OR t.slug = {:tag}))',
    );
    params.tag = tag;
  }

  var whereSql = where.join(' AND ');
  var countRow = new DynamicModel({ total: 0 });
  dao.db().newQuery('SELECT COUNT(*) AS total FROM posts AS p WHERE ' + whereSql).bind(params).one(countRow);
  var totalItems = Number(countRow.total || 0);
  var totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / perPage);
  var offset = (page - 1) * perPage;

  var idRows = arrayOf(new DynamicModel({ id: '' }));
  params.limit = perPage;
  params.offset = offset;
  dao.db().newQuery(
    'SELECT p.id AS id FROM posts AS p WHERE ' + whereSql +
    ' ORDER BY p.is_pinned DESC, p.created DESC, p.id DESC LIMIT {:limit} OFFSET {:offset}',
  ).bind(params).all(idRows);

  var ids = [];
  for (var i = 0; i < idRows.length; i++) {
    if (idRows[i].id) ids.push(String(idRows[i].id));
  }
  var tagMap = loadTagsForPosts(dao, ids);
  var items = [];
  for (var j = 0; j < ids.length; j++) {
    try {
      var rec = dao.findRecordById('posts', ids[j]);
      items.push(formatPost(rec, tagMap[ids[j]] || [], includeContent));
    } catch (_) {}
  }

  return c.json(200, {
    page: page,
    perPage: perPage,
    totalItems: totalItems,
    totalPages: totalPages,
    items: items,
  });
}

function getPost(c) {
  auth.authenticateAgent(c, { requiredScope: 'posts:read', kind: 'read' });
  var dao = $app.dao();
  var key = String(c.pathParam('id') || '').trim();
  var rec = findPostByIdOrSlug(dao, key);
  if (!rec) throw auth.apiError(404, 'POST_NOT_FOUND');
  var tagMap = loadTagsForPosts(dao, [rec.id]);
  return c.json(200, formatPost(rec, tagMap[rec.id] || [], true));
}

function createPost(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'posts:write', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();

  var title = String(body.title == null ? '' : body.title).trim();
  if (!title || title.length > MAX_TITLE_LEN) throw auth.apiError(400, 'INVALID_TITLE');

  var content = String(body.content == null ? '' : body.content);
  if (!content.trim() || content.length > MAX_CONTENT_LEN) throw auth.apiError(400, 'INVALID_CONTENT');

  var excerpt = String(body.excerpt == null ? '' : body.excerpt).trim();
  if (excerpt.length > MAX_EXCERPT_LEN) throw auth.apiError(400, 'INVALID_EXCERPT');

  var status = body.status == null || body.status === '' ? 'draft' : String(body.status).trim();
  if (VALID_STATUSES.indexOf(status) === -1) throw auth.apiError(400, 'INVALID_STATUS');

  var slug = body.slug != null && String(body.slug).trim() !== ''
    ? validateExplicitSlug(body.slug)
    : normalizeSlug('', title);

  var scheduledAt = validateScheduledAt(body.scheduled_at, status);
  var publishedAt = '';
  if (status === 'published') {
    if (body.published_at) {
      var pubMs = Date.parse(String(body.published_at));
      publishedAt = isFinite(pubMs) ? new Date(pubMs).toISOString() : new Date().toISOString();
    } else {
      publishedAt = new Date().toISOString();
    }
  }

  var tagIds = resolveTagIds(dao, body);
  var createdId = '';

  dao.runInTransaction(function (txDao) {
    assertSlugUnique(txDao, slug, '');
    var postsCol = txDao.findCollectionByNameOrId('posts');
    var rec = new Record(postsCol);
    rec.set('title', title);
    rec.set('slug', slug);
    rec.set('content', content);
    rec.set('excerpt', excerpt);
    rec.set('status', status);
    // 强制钉死作者与初始计数，忽略外部传入
    rec.set('author', authCtx.ownerId);
    rec.set('views', 0);
    rec.set('likes', 0);
    if (publishedAt) rec.set('published_at', publishedAt);
    if (scheduledAt) rec.set('scheduled_at', scheduledAt);
    if (typeof body.is_pinned === 'boolean') rec.set('is_pinned', body.is_pinned);
    if (typeof body.is_featured === 'boolean') rec.set('is_featured', body.is_featured);
    if (body.seo_title != null) rec.set('seo_title', String(body.seo_title).trim().slice(0, MAX_SEO_TITLE_LEN));
    if (body.seo_description != null) rec.set('seo_description', String(body.seo_description).trim().slice(0, MAX_SEO_DESC_LEN));
    if (body.seo_keywords != null) rec.set('seo_keywords', String(body.seo_keywords).trim().slice(0, MAX_SEO_KW_LEN));

    txDao.saveRecord(rec);
    createdId = rec.id;
    if (tagIds !== null) syncPostTags(txDao, createdId, tagIds);
  });

  var fresh = dao.findRecordById('posts', createdId);
  var tagMap = loadTagsForPosts(dao, [createdId]);

  purgePostSafely('create', { id: createdId, status: status, slug: slug }, null);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_create_posts',
    targetCollection: 'posts',
    targetId: createdId,
    summary: 'create post (' + status + '): ' + title,
  });

  return c.json(201, formatPost(fresh, tagMap[createdId] || [], true));
}

function updatePost(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'posts:write', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var key = String(c.pathParam('id') || '').trim();
  var existing = findPostByIdOrSlug(dao, key);
  if (!existing) throw auth.apiError(404, 'POST_NOT_FOUND');

  var tagIds = resolveTagIds(dao, body);
  var prevSnapshot = {
    id: existing.id,
    status: String(existing.getString('status') || 'draft'),
    slug: String(existing.getString('slug') || ''),
    title: String(existing.getString('title') || ''),
    excerpt: String(existing.getString('excerpt') || ''),
    content: String(existing.getString('content') || ''),
  };

  var nextTitle = Object.prototype.hasOwnProperty.call(body, 'title')
    ? String(body.title == null ? '' : body.title).trim()
    : prevSnapshot.title;
  if (!nextTitle || nextTitle.length > MAX_TITLE_LEN) throw auth.apiError(400, 'INVALID_TITLE');

  var nextContent = Object.prototype.hasOwnProperty.call(body, 'content')
    ? String(body.content == null ? '' : body.content)
    : prevSnapshot.content;
  if (!nextContent.trim() || nextContent.length > MAX_CONTENT_LEN) throw auth.apiError(400, 'INVALID_CONTENT');

  var nextExcerpt = Object.prototype.hasOwnProperty.call(body, 'excerpt')
    ? String(body.excerpt == null ? '' : body.excerpt).trim()
    : prevSnapshot.excerpt;
  if (nextExcerpt.length > MAX_EXCERPT_LEN) throw auth.apiError(400, 'INVALID_EXCERPT');

  var nextStatus = Object.prototype.hasOwnProperty.call(body, 'status')
    ? String(body.status == null ? '' : body.status).trim()
    : prevSnapshot.status;
  if (VALID_STATUSES.indexOf(nextStatus) === -1) throw auth.apiError(400, 'INVALID_STATUS');

  var nextSlug = Object.prototype.hasOwnProperty.call(body, 'slug')
    ? validateExplicitSlug(body.slug)
    : prevSnapshot.slug;

  var hasScheduledParam = Object.prototype.hasOwnProperty.call(body, 'scheduled_at');
  var nextScheduledAt = hasScheduledParam
    ? validateScheduledAt(body.scheduled_at, nextStatus)
    : (nextStatus === 'draft' ? String(existing.getString('scheduled_at') || '') : '');

  var contentChanged = (
    nextTitle !== prevSnapshot.title ||
    nextExcerpt !== prevSnapshot.excerpt ||
    nextContent !== prevSnapshot.content
  );

  dao.runInTransaction(function (txDao) {
    var rec = txDao.findRecordById('posts', existing.id);
    if (nextSlug !== prevSnapshot.slug) {
      assertSlugUnique(txDao, nextSlug, rec.id);
    }

    // 正文/标题/摘要发生变化前自动写入 post_versions 快照，支持后台一键恢复
    if (contentChanged) {
      try {
        var pvCol = txDao.findCollectionByNameOrId('post_versions');
        var ver = new Record(pvCol);
        ver.set('post_id', rec.id);
        ver.set('title', prevSnapshot.title.slice(0, MAX_TITLE_LEN));
        ver.set('excerpt', prevSnapshot.excerpt.slice(0, MAX_EXCERPT_LEN));
        ver.set('content', prevSnapshot.content);
        ver.set('editor', authCtx.ownerId);
        txDao.saveRecord(ver);
      } catch (_) {}
    }

    rec.set('title', nextTitle);
    rec.set('slug', nextSlug);
    rec.set('content', nextContent);
    rec.set('excerpt', nextExcerpt);
    rec.set('status', nextStatus);
    rec.set('scheduled_at', nextScheduledAt);

    if (nextStatus === 'published' && !String(rec.getString('published_at') || '').trim()) {
      rec.set('published_at', new Date().toISOString());
    }
    if (Object.prototype.hasOwnProperty.call(body, 'is_pinned') && typeof body.is_pinned === 'boolean') {
      rec.set('is_pinned', body.is_pinned);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'is_featured') && typeof body.is_featured === 'boolean') {
      rec.set('is_featured', body.is_featured);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'seo_title')) {
      rec.set('seo_title', String(body.seo_title == null ? '' : body.seo_title).trim().slice(0, MAX_SEO_TITLE_LEN));
    }
    if (Object.prototype.hasOwnProperty.call(body, 'seo_description')) {
      rec.set('seo_description', String(body.seo_description == null ? '' : body.seo_description).trim().slice(0, MAX_SEO_DESC_LEN));
    }
    if (Object.prototype.hasOwnProperty.call(body, 'seo_keywords')) {
      rec.set('seo_keywords', String(body.seo_keywords == null ? '' : body.seo_keywords).trim().slice(0, MAX_SEO_KW_LEN));
    }

    txDao.saveRecord(rec);
    if (tagIds !== null) syncPostTags(txDao, rec.id, tagIds);
  });

  var fresh = dao.findRecordById('posts', existing.id);
  var tagMap = loadTagsForPosts(dao, [existing.id]);

  purgePostSafely('update', { id: existing.id, status: nextStatus, slug: nextSlug }, prevSnapshot);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_update_posts',
    targetCollection: 'posts',
    targetId: existing.id,
    summary: 'update post (' + prevSnapshot.status + '->' + nextStatus + '): ' + nextTitle,
  });

  return c.json(200, formatPost(fresh, tagMap[existing.id] || [], true));
}

function updatePostStatus(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'posts:write', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var key = String(c.pathParam('id') || '').trim();
  var existing = findPostByIdOrSlug(dao, key);
  if (!existing) throw auth.apiError(404, 'POST_NOT_FOUND');

  var nextStatus = String(body.status == null ? '' : body.status).trim();
  if (VALID_STATUSES.indexOf(nextStatus) === -1) throw auth.apiError(400, 'INVALID_STATUS');

  var prevSnapshot = {
    id: existing.id,
    status: String(existing.getString('status') || 'draft'),
    slug: String(existing.getString('slug') || ''),
  };

  var hasScheduledParam = Object.prototype.hasOwnProperty.call(body, 'scheduled_at');
  var nextScheduledAt = hasScheduledParam
    ? validateScheduledAt(body.scheduled_at, nextStatus)
    : (nextStatus === 'draft' ? String(existing.getString('scheduled_at') || '') : '');

  dao.runInTransaction(function (txDao) {
    var rec = txDao.findRecordById('posts', existing.id);
    rec.set('status', nextStatus);
    rec.set('scheduled_at', nextScheduledAt);
    if (nextStatus === 'published' && !String(rec.getString('published_at') || '').trim()) {
      rec.set('published_at', new Date().toISOString());
    }
    txDao.saveRecord(rec);
  });

  var fresh = dao.findRecordById('posts', existing.id);
  var tagMap = loadTagsForPosts(dao, [existing.id]);

  purgePostSafely('update', { id: existing.id, status: nextStatus, slug: prevSnapshot.slug }, prevSnapshot);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_status_posts',
    targetCollection: 'posts',
    targetId: existing.id,
    summary: 'status post (' + prevSnapshot.status + '->' + nextStatus + '): ' + String(fresh.getString('title') || existing.id),
  });

  return c.json(200, formatPost(fresh, tagMap[existing.id] || [], false));
}

module.exports = {
  listPosts: listPosts,
  getPost: getPost,
  createPost: createPost,
  updatePost: updatePost,
  updatePostStatus: updatePostStatus,
  _internal: {
    normalizeSlug: normalizeSlug,
  },
};
