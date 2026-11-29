/// <reference path="../pb_data/types.d.ts" />

// A2（2026-11-28 后端可靠性计划 §2）：posts 新增可空 scheduled_at。
//
// 语义（UTC 存储，Asia/Shanghai 仅用于前端展示）：
//   * scheduled_at 只表示「未来某个 UTC 时刻自动发布」，由 pb_hooks/scheduled_publish.pb.js
//     的 cron 消费；发布成功时同一事务把它清空，并把计划时刻写入 published_at。
//   * published_at 继续表示「已发布文章的发布时间」，归档、RSS、详情页和后台展示都读它；
//     本次迁移不改写、不回填 published_at。
//   * 字段可空（required=false、默认空串）：旧代码/旧客户端完全不认识该字段时，
//     新建/更新文章照常成功；旧 cron 只读 published_at，同样忽略该字段（新旧 schema 共存）。
//
// 为什么不自动迁移历史排期：
//   旧实现把 published_at 同时当作「发布时间」和「排期时间」。draft + 过去的 published_at
//   既可能是已撤稿，也可能是错过排期的历史数据（计划 §2 明确「禁止自动公开这批记录」）。
//   自动搬运会把无法区分语义的记录变成新的自动发布任务，因此本迁移只加字段；
//   历史排期的盘点/分类/转入命令见 docs/scheduled-at-cutover.md（人工确认后执行）。
//
// 索引：cron 每分钟按 (status, scheduled_at) 取到期草稿；沿用 001 已建索引的命名风格，
// 只追加、不改动既有索引。v0.22.48 JSVM 不再保证数组高阶方法，索引比较用 for 循环。
//
// 回滚（down）：
//   * 移除 (status, scheduled_at) 索引项与 scheduled_at 字段，文章数据不受影响；
//   * 字段内已写入的排期值会随列删除而丢失 —— 回滚前必须先导出排期清单（见 docs/scheduled-at-cutover.md），
//     否则旧 cron 无法知道这些草稿的发布时间。
//   * 回滚顺序：先停用新 cron / 部署旧代码，再执行 down；只保留新字段不影响旧代码，
//     因此「先加字段、后切代码」是安全的中间态。
const SCHEDULE_FIELD = 'scheduled_at';
const SCHEDULE_INDEX = 'CREATE INDEX IF NOT EXISTS idx_posts_status_scheduled ON posts (status, scheduled_at)';
const SCHEDULE_INDEX_MARKER = 'idx_posts_status_scheduled';

function loadPosts(dao) {
  try {
    return dao.findCollectionByNameOrId('posts');
  } catch (_) {
    return null;
  }
}

function hasField(posts, name) {
  try {
    return !!posts.schema.getFieldByName(name);
  } catch (_) {
    return false;
  }
}

function indexesWith(posts, add) {
  // 项目已知陷阱：不用 Array.prototype 的高阶方法，显式循环重建数组。
  const current = posts.indexes || [];
  const next = [];
  let found = false;
  for (let i = 0; i < current.length; i++) {
    const entry = String(current[i]);
    if (entry.indexOf(SCHEDULE_INDEX_MARKER) !== -1) {
      found = true;
      if (!add) continue;
    }
    next.push(entry);
  }
  if (add && !found) next.push(SCHEDULE_INDEX);
  return next;
}

migrate((db) => {
  const dao = new Dao(db);
  const posts = loadPosts(dao);
  if (!posts) return; // 集合尚未创建：由 001 初始化迁移负责，迁移可重复执行。

  if (!hasField(posts, SCHEDULE_FIELD)) {
    posts.schema.addField(new SchemaField({
      name: SCHEDULE_FIELD,
      type: 'date',
      required: false,
      options: { min: '', max: '' },
    }));
  }
  posts.indexes = indexesWith(posts, true);
  dao.saveCollection(posts);
}, (db) => {
  const dao = new Dao(db);
  const posts = loadPosts(dao);
  if (!posts) return;

  let fieldId = '';
  try {
    const field = posts.schema.getFieldByName(SCHEDULE_FIELD);
    if (field && field.id) fieldId = field.id;
  } catch (_) {
    fieldId = '';
  }
  if (fieldId) posts.schema.removeField(fieldId);
  posts.indexes = indexesWith(posts, false);
  dao.saveCollection(posts);
});
