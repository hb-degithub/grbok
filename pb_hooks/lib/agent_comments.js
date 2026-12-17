'use strict';

// Gemini Agent 评论受限管理模块（无硬删除能力、无外发 SMTP 邮件副作用）。
//
// 安全与业务约束：
//   - comments:read      返回评论内容与评论者昵称/邮箱/等级/审核字段（绝不暴露原始 ip_address）
//   - comments:moderate  仅允许修改 status (approved|pending|spam) 与 deleted (boolean)，禁止篡改原评论正文
//   - comments:reply     以 Token 归属博主名义发表回复/评论，复用 comment_moderation 清洗与最大深度 5 层校验，
//                        直接通过 DAO 落库，不入队 comment_mail_outbox。

var auth = require('./agent_auth.js');
var requestBody = require('./request_body.js');
var moderation = require('./comment_moderation.js');
var aiCommentWorker = require('./ai_comment_worker.js');

var VALID_STATUSES = ['pending', 'approved', 'spam'];
var MAX_PER_PAGE = 50;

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

function formatComment(record, postMeta) {
  return {
    id: record.id,
    post_id: String(record.getString('post_id') || ''),
    post_title: postMeta ? String(postMeta.title || '') : '',
    post_slug: postMeta ? String(postMeta.slug || '') : '',
    parent_id: String(record.getString('parent_id') || '') || null,
    author_name: String(record.getString('author_name') || ''),
    author_email: String(record.getString('author_email') || ''),
    author_level: Number(record.getInt('author_level') || 0),
    content: String(record.getString('content') || ''),
    status: String(record.getString('status') || 'pending'),
    deleted: !!record.getBool('deleted'),
    edited: !!record.getBool('edited'),
    edited_at: String(record.getString('edited_at') || ''),
    likes: Number(record.getInt('likes') || 0),
    is_ai: !!record.getBool('is_ai'),
    ai_verdict: String(record.getString('ai_verdict') || ''),
    ai_reason: String(record.getString('ai_reason') || ''),
    created: String(record.getString('created') || ''),
    updated: String(record.getString('updated') || ''),
  };
}

function loadPostMetaMap(dao, postIds) {
  var map = {};
  if (!postIds || postIds.length === 0) return map;
  var unique = [];
  var seen = {};
  for (var i = 0; i < postIds.length; i++) {
    var pid = String(postIds[i] || '').trim();
    if (!pid || seen[pid]) continue;
    seen[pid] = true;
    unique.push(pid);
  }
  if (unique.length === 0) return map;
  var placeholders = [];
  var params = {};
  for (var j = 0; j < unique.length; j++) {
    var key = 'p' + j;
    placeholders.push('{:' + key + '}');
    params[key] = unique[j];
  }
  var rows = arrayOf(new DynamicModel({ id: '', title: '', slug: '' }));
  try {
    dao.db().newQuery(
      'SELECT id, title, slug FROM posts WHERE id IN (' + placeholders.join(', ') + ')',
    ).bind(params).all(rows);
  } catch (_) {
    return map;
  }
  for (var k = 0; k < rows.length; k++) {
    map[String(rows[k].id)] = {
      title: String(rows[k].title || ''),
      slug: String(rows[k].slug || ''),
    };
  }
  return map;
}

function listComments(c) {
  auth.authenticateAgent(c, { requiredScope: 'comments:read', kind: 'read' });
  var dao = $app.dao();

  var page = readIntParam(c, 'page', 1, 1, 10000);
  var perPage = readIntParam(c, 'perPage', 20, 1, MAX_PER_PAGE);
  var status = String(c.queryParam('status') || '').trim();
  var postId = String(c.queryParam('post_id') || '').trim();
  var deletedParam = String(c.queryParam('deleted') || '').trim().toLowerCase();

  if (status && VALID_STATUSES.indexOf(status) === -1) {
    throw auth.apiError(400, 'INVALID_STATUS');
  }

  var where = ['1 = 1'];
  var params = {};

  if (status) {
    where.push('c.status = {:status}');
    params.status = status;
  }
  if (postId) {
    where.push('c.post_id = {:postId}');
    params.postId = postId;
  }
  if (deletedParam === 'true' || deletedParam === '1') {
    where.push('c.deleted = 1');
  } else if (deletedParam === 'false' || deletedParam === '0') {
    where.push('(c.deleted = 0 OR c.deleted IS NULL)');
  }

  var whereSql = where.join(' AND ');
  var countRow = new DynamicModel({ total: 0 });
  dao.db().newQuery('SELECT COUNT(*) AS total FROM comments AS c WHERE ' + whereSql).bind(params).one(countRow);
  var totalItems = Number(countRow.total || 0);
  var totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / perPage);
  var offset = (page - 1) * perPage;

  var idRows = arrayOf(new DynamicModel({ id: '' }));
  params.limit = perPage;
  params.offset = offset;
  dao.db().newQuery(
    'SELECT c.id AS id FROM comments AS c WHERE ' + whereSql +
    ' ORDER BY c.created DESC, c.id DESC LIMIT {:limit} OFFSET {:offset}',
  ).bind(params).all(idRows);

  var records = [];
  var postIds = [];
  for (var i = 0; i < idRows.length; i++) {
    try {
      var rec = dao.findRecordById('comments', String(idRows[i].id));
      records.push(rec);
      postIds.push(String(rec.getString('post_id') || ''));
    } catch (_) {}
  }

  var postMap = loadPostMetaMap(dao, postIds);
  var items = [];
  for (var j = 0; j < records.length; j++) {
    var r = records[j];
    items.push(formatComment(r, postMap[String(r.getString('post_id') || '')] || null));
  }

  return c.json(200, {
    page: page,
    perPage: perPage,
    totalItems: totalItems,
    totalPages: totalPages,
    items: items,
  });
}

function moderateComment(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'comments:moderate', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var id = String(c.pathParam('id') || '').trim();
  if (!id) throw auth.apiError(404, 'COMMENT_NOT_FOUND');

  var existing = null;
  try { existing = dao.findRecordById('comments', id); } catch (_) { existing = null; }
  if (!existing) throw auth.apiError(404, 'COMMENT_NOT_FOUND');

  var hasStatus = Object.prototype.hasOwnProperty.call(body, 'status');
  var hasDeleted = Object.prototype.hasOwnProperty.call(body, 'deleted');
  if (!hasStatus && !hasDeleted) {
    throw auth.apiError(400, 'NO_MODERATION_FIELDS');
  }

  var nextStatus = existing.getString('status') || 'pending';
  if (hasStatus) {
    nextStatus = String(body.status == null ? '' : body.status).trim();
    if (VALID_STATUSES.indexOf(nextStatus) === -1) {
      throw auth.apiError(400, 'INVALID_STATUS');
    }
  }
  var nextDeleted = existing.getBool('deleted');
  if (hasDeleted) {
    if (typeof body.deleted !== 'boolean') {
      throw auth.apiError(400, 'INVALID_DELETED_FLAG');
    }
    nextDeleted = body.deleted;
  }

  var prevStatus = String(existing.getString('status') || 'pending');
  var prevDeleted = !!existing.getBool('deleted');

  dao.runInTransaction(function (txDao) {
    var rec = txDao.findRecordById('comments', id);
    rec.set('status', nextStatus);
    rec.set('deleted', nextDeleted);
    txDao.saveRecord(rec);
  });

  var fresh = dao.findRecordById('comments', id);
  var postMap = loadPostMetaMap(dao, [String(fresh.getString('post_id') || '')]);

  auth.writeAgentAudit(authCtx, {
    action: 'agent_moderate_comments',
    targetCollection: 'comments',
    targetId: id,
    summary: 'moderate comment status=' + prevStatus + '->' + nextStatus + ' deleted=' + String(prevDeleted) + '->' + String(nextDeleted),
  });

  return c.json(200, formatComment(fresh, postMap[String(fresh.getString('post_id') || '')] || null));
}

function createOwnerComment(authCtx, postId, parentId, rawContent) {
  var dao = $app.dao();
  var clean = moderation.sanitizeContent(rawContent);
  if (!clean || clean.length > moderation.MAX_CONTENT_LENGTH) {
    throw auth.apiError(400, 'INVALID_CONTENT');
  }

  var post = null;
  try { post = dao.findRecordById('posts', postId); } catch (_) { post = null; }
  if (!post) throw auth.apiError(404, 'POST_NOT_FOUND');

  if (parentId) {
    var parent = null;
    try { parent = dao.findRecordById('comments', parentId); } catch (_) { parent = null; }
    if (!parent) throw auth.apiError(404, 'PARENT_COMMENT_NOT_FOUND');
    if (String(parent.getString('post_id') || '') !== post.id) {
      throw auth.apiError(400, 'PARENT_POST_MISMATCH');
    }
    if (parent.getBool('deleted')) {
      throw auth.apiError(400, 'PARENT_COMMENT_DELETED');
    }
    // 复用 ai_comment_worker.resolveCommentThread 校验楼层深度（最深 5 层）
    var thread = aiCommentWorker.resolveCommentThread(dao, parent);
    if (!thread || thread.cycle || thread.missingId || thread.truncated || thread.depth >= aiCommentWorker.MAX_NESTING_DEPTH) {
      throw auth.apiError(400, 'MAX_NESTING_DEPTH_EXCEEDED');
    }
  }

  var ownerLevel = 0;
  try { ownerLevel = Number(authCtx.owner.getInt('level') || 0); } catch (_) { ownerLevel = 0; }

  var createdId = '';
  dao.runInTransaction(function (txDao) {
    var col = txDao.findCollectionByNameOrId('comments');
    var rec = new Record(col);
    rec.set('post_id', post.id);
    if (parentId) rec.set('parent_id', parentId);
    rec.set('author_name', authCtx.ownerName.slice(0, moderation.MAX_AUTHOR_NAME_LENGTH));
    rec.set('author_email', authCtx.ownerEmail);
    try { rec.set('author_user', authCtx.ownerId); } catch (_) {}
    try { rec.set('author_level', ownerLevel); } catch (_) {}
    rec.set('content', clean);
    rec.set('status', 'approved');
    rec.set('deleted', false);
    rec.set('is_ai', false);
    rec.set('ip_address', '');
    txDao.saveRecord(rec);
    createdId = rec.id;
  });

  var fresh = dao.findRecordById('comments', createdId);
  auth.writeAgentAudit(authCtx, {
    action: 'agent_reply_comments',
    targetCollection: 'comments',
    targetId: createdId,
    summary: (parentId ? 'reply comment ' + parentId : 'comment post ' + post.id) + ': ' + clean.slice(0, 80),
  });

  return formatComment(fresh, {
    title: String(post.getString('title') || ''),
    slug: String(post.getString('slug') || ''),
  });
}

function replyComment(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'comments:reply', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var parentId = String(c.pathParam('id') || '').trim();
  if (!parentId) throw auth.apiError(404, 'COMMENT_NOT_FOUND');

  var parent = null;
  try { parent = dao.findRecordById('comments', parentId); } catch (_) { parent = null; }
  if (!parent) throw auth.apiError(404, 'COMMENT_NOT_FOUND');

  var postId = String(parent.getString('post_id') || '').trim();
  var dto = createOwnerComment(authCtx, postId, parentId, body.content);
  return c.json(201, dto);
}

function createPostComment(c) {
  var authCtx = auth.authenticateAgent(c, { requiredScope: 'comments:reply', kind: 'write' });
  var body = readJsonBody(c);
  var dao = $app.dao();
  var postKey = String(c.pathParam('id') || '').trim();
  if (!postKey) throw auth.apiError(404, 'POST_NOT_FOUND');

  var post = null;
  try { post = dao.findRecordById('posts', postKey); } catch (_) { post = null; }
  if (!post) {
    try { post = dao.findFirstRecordByFilter('posts', 'slug = {:slug}', { slug: postKey }); } catch (_) { post = null; }
  }
  if (!post) throw auth.apiError(404, 'POST_NOT_FOUND');

  var dto = createOwnerComment(authCtx, post.id, '', body.content);
  return c.json(201, dto);
}

module.exports = {
  listComments: listComments,
  moderateComment: moderateComment,
  replyComment: replyComment,
  createPostComment: createPostComment,
};
