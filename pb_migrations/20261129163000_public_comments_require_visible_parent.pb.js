/// <reference path="../pb_data/types.d.ts" />

// A4 复审修正（2026-11-29）：公开评论视图要求“父评论仍可见”。
//
// 背景：编辑已批准评论时，非可信作者的父评论会退回 pending 并离开
// public_comments；但它已批准的 AI/人工子回复仍是 approved，会因父节点缺失
// 被前端 buildCommentTree 提升为根评论（可见孤儿回复）。
// 修复：视图只展示 parent_id 为空或父评论 approved 且未删除的评论。
// 子评论自身状态不改动；父评论重新通过审核后，子回复自动恢复可见。
//
// 只新增迁移，不修改已应用的 20260921000200 视图迁移。

const PUBLIC_COMMENTS_QUERY = `SELECT
      comments.id,
      comments.post_id,
      comments.author_name,
      comments.content,
      comments.parent_id,
      comments.status,
      comments.created,
      comments.updated,
      comments.likes,
      comments.edited,
      comments.edited_at,
      comments.deleted,
      comments.is_ai,
      users.level as author_level
    FROM comments
    LEFT JOIN users ON comments.author_user = users.id
    WHERE comments.status = "approved" AND comments.deleted = false
      AND (
        comments.parent_id = ""
        OR comments.parent_id IS NULL
        OR EXISTS (
          SELECT 1 FROM comments AS parent
          WHERE parent.id = comments.parent_id
            AND parent.status = "approved"
            AND parent.deleted = false
        )
      )`;

migrate((db) => {
  const dao = new Dao(db);
  const publicComments = dao.findCollectionByNameOrId('public_comments');
  if (!publicComments) throw new Error('public_comments collection is required');
  publicComments.options = { query: PUBLIC_COMMENTS_QUERY };
  dao.saveCollection(publicComments);
}, (db) => {
  // 回滚：恢复“仅过滤自身状态”的上一版视图。
  const dao = new Dao(db);
  const publicComments = dao.findCollectionByNameOrId('public_comments');
  if (publicComments) {
    publicComments.options = {
      query: `SELECT
      comments.id,
      comments.post_id,
      comments.author_name,
      comments.content,
      comments.parent_id,
      comments.status,
      comments.created,
      comments.updated,
      comments.likes,
      comments.edited,
      comments.edited_at,
      comments.deleted,
      comments.is_ai,
      users.level as author_level
    FROM comments
    LEFT JOIN users ON comments.author_user = users.id
    WHERE comments.status = "approved" AND comments.deleted = false`,
    };
    dao.saveCollection(publicComments);
  }
});
