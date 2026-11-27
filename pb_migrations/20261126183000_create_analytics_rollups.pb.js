/// <reference path="../pb_data/types.d.ts" />

// 2026-11-26 Task 2：建立匿名日汇总所需的私有 schema，并给 page_views 增加
// 文章归属与地理状态。设计见 docs/superpowers/specs/2026-11-26-analytics-redesign-design.md。
//
// 本迁移只做「新增」，不改任何已应用迁移，也不删除任何历史行：
//   1) 新增 analytics_daily / analytics_daily_dimensions / analytics_meta 三个集合，
//      五个 API 规则全部 null —— 只有服务端 DAO / cron / hook 能读写，公开 API
//      不能枚举匿名汇总或单条记录；
//   2) analytics_daily.day 唯一、analytics_daily_dimensions 的
//      (day, dimension, value_key) 唯一、analytics_meta 的 singleton key 唯一：
//      用 SQLite unique index 强制，不是只靠应用层自觉；
//   3) page_views 增加可空 post_id（relation -> posts, cascadeDelete=false）与
//      geo_status（resolved|unavailable|unresolved），并补三个复合索引：
//      (event, created) / (post_id, event, created) / (visitor_hash, path, created)。
//
// cascadeDelete 必须为 false：文章删除后允许保留不可关联的历史 ID，绝不能级联
// 删除原始访问统计（历史归属进入汇总里的「已下架/已删除」桶）。
//
// 回滚（down）：只删除本迁移新增的集合、字段与索引，绝不删除旧行。生产回滚前
// 仍需按 AGENTS.md 备份 pb_data（Docker volume），异常时停止写入、恢复备份并重启。
//
// PB JSVM 限制：不使用原生数组方法（map/filter/forEach 等），循环统一用 for。
migrate((db) => {
  const dao = new Dao(db);

  function find(name) {
    try { return dao.findCollectionByNameOrId(name); } catch (_) { return null; }
  }

  function ensureField(collection, field) {
    try {
      const existing = collection.schema.getFieldByName(field.name);
      if (existing && existing.id) field.id = existing.id;
    } catch (_) {}
    collection.schema.addField(new SchemaField(field));
  }

  function ensureIndex(collection, statement, name) {
    const current = collection.indexes || [];
    for (let i = 0; i < current.length; i++) {
      if (String(current[i]).indexOf(name) !== -1) return;
    }
    current.push(statement);
    collection.indexes = current;
  }

  function lockRules(collection) {
    collection.listRule = null;
    collection.viewRule = null;
    collection.createRule = null;
    collection.updateRule = null;
    collection.deleteRule = null;
  }

  // ---------------------------------------------------------------- analytics_daily
  let daily = find('analytics_daily');
  if (!daily) {
    daily = new Collection({ name: 'analytics_daily', type: 'base', system: false, schema: [] });
  }
  lockRules(daily);
  // day：Asia/Shanghai 自然日（YYYY-MM-DD），唯一。零浏览日也必须写一行，
  // 用于区分「已确认零浏览」与「尚未日结」。
  ensureField(daily, { name: 'day', type: 'text', required: true, options: { min: 10, max: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' } });
  ensureField(daily, { name: 'page_views', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(daily, { name: 'visitor_days', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(daily, { name: 'geo_resolved_views', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(daily, { name: 'geo_unavailable_views', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(daily, { name: 'geo_unresolved_views', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(daily, { name: 'finalized_at', type: 'date', required: false, options: { min: '', max: '' } });
  ensureIndex(daily, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_daily_day ON analytics_daily (day)', 'idx_analytics_daily_day');
  dao.saveCollection(daily);

  // ------------------------------------------------- analytics_daily_dimensions
  // value_key：post ID / 站内 pathname / referrer origin / 国家代码 /
  // country|region_code（region 统一键）/ UA 分类；已下架文章统一进 unavailable。
  // 汇总表绝不保存 visitor_hash、IP、完整 referrer、UA、秒级时间或城市。
  let dimensions = find('analytics_daily_dimensions');
  if (!dimensions) {
    dimensions = new Collection({ name: 'analytics_daily_dimensions', type: 'base', system: false, schema: [] });
  }
  lockRules(dimensions);
  ensureField(dimensions, { name: 'day', type: 'text', required: true, options: { min: 10, max: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' } });
  ensureField(dimensions, {
    name: 'dimension',
    type: 'select',
    required: true,
    options: { maxSelect: 1, values: ['post', 'path', 'referrer', 'country', 'region', 'device'] },
  });
  ensureField(dimensions, { name: 'value_key', type: 'text', required: true, options: { min: 1, max: 500, pattern: '' } });
  ensureField(dimensions, { name: 'page_views', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(dimensions, { name: 'visitor_days', type: 'number', required: false, options: { min: 0, max: null, noDecimal: true } });
  ensureField(dimensions, { name: 'finalized_at', type: 'date', required: false, options: { min: '', max: '' } });
  ensureIndex(
    dimensions,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_daily_dimensions_key ON analytics_daily_dimensions (day, dimension, value_key)',
    'idx_analytics_daily_dimensions_key',
  );
  dao.saveCollection(dimensions);

  // ---------------------------------------------------------------- analytics_meta
  // 单例状态：固定 key='analytics'，时区固定 Asia/Shanghai，日结水位只在这里。
  let meta = find('analytics_meta');
  if (!meta) {
    meta = new Collection({ name: 'analytics_meta', type: 'base', system: false, schema: [] });
  }
  lockRules(meta);
  ensureField(meta, { name: 'key', type: 'text', required: true, options: { min: 1, max: 64, pattern: '' } });
  ensureField(meta, { name: 'timezone', type: 'text', required: false, options: { min: 0, max: 64, pattern: '' } });
  ensureField(meta, { name: 'source_min_day', type: 'text', required: false, options: { min: 0, max: 10, pattern: '' } });
  ensureField(meta, { name: 'last_finalized_day', type: 'text', required: false, options: { min: 0, max: 10, pattern: '' } });
  ensureField(meta, { name: 'updated_at', type: 'date', required: false, options: { min: '', max: '' } });
  ensureIndex(meta, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_meta_key ON analytics_meta (key)', 'idx_analytics_meta_key');
  dao.saveCollection(meta);

  // ---------------------------------------------------------------- page_views
  const views = find('page_views');
  if (!views) {
    throw new Error('page_views collection is required before the analytics rollups migration');
  }
  const posts = find('posts');
  if (!posts) {
    throw new Error('posts collection is required before the analytics rollups migration');
  }

  // 文章归属：可空（历史行按 Task 3 回填），cascadeDelete=false 保留历史归属。
  ensureField(views, {
    name: 'post_id',
    type: 'relation',
    required: false,
    options: { collectionId: posts.id, cascadeDelete: false, minSelect: null, maxSelect: 1, displayFields: ['title'] },
  });
  // 地理解析状态：resolved（已解析）/ unavailable（GeoIP 未配置）/
  // unresolved（已配置但解析失败或无匹配）。历史空 country 需按配置证据回填，
  // 不得把「未配置」伪装成「解析失败」。
  ensureField(views, {
    name: 'geo_status',
    type: 'select',
    required: false,
    options: { maxSelect: 1, values: ['resolved', 'unavailable', 'unresolved'] },
  });

  // 复合索引：窗口查询 / 文章下钻 / 同日同路径去重。
  ensureIndex(views, 'CREATE INDEX IF NOT EXISTS idx_page_views_event_created ON page_views (event, created)', 'idx_page_views_event_created');
  ensureIndex(views, 'CREATE INDEX IF NOT EXISTS idx_page_views_post_event_created ON page_views (post_id, event, created)', 'idx_page_views_post_event_created');
  ensureIndex(views, 'CREATE INDEX IF NOT EXISTS idx_page_views_visitor_path_created ON page_views (visitor_hash, path, created)', 'idx_page_views_visitor_path_created');

  dao.saveCollection(views);
}, (db) => {
  // 只回滚本迁移新增的内容：三个集合、page_views 的两个字段与三个索引。
  // 绝不删除 page_views / posts 的历史行；已删除的过期原始事件只能由备份恢复。
  const dao = new Dao(db);
  const newCollections = ['analytics_daily', 'analytics_daily_dimensions', 'analytics_meta'];
  for (let i = 0; i < newCollections.length; i++) {
    try {
      const collection = dao.findCollectionByNameOrId(newCollections[i]);
      dao.deleteCollection(collection);
    } catch (_) {}
  }

  let views = null;
  try {
    views = dao.findCollectionByNameOrId('page_views');
  } catch (_) {
    views = null;
  }
  if (!views) return;

  const removedFields = ['post_id', 'geo_status'];
  for (let f = 0; f < removedFields.length; f++) {
    try {
      const field = views.schema.getFieldByName(removedFields[f]);
      if (field && field.id) views.schema.removeField(field.id);
    } catch (_) {}
  }

  const removedIndexes = [
    'idx_page_views_event_created',
    'idx_page_views_post_event_created',
    'idx_page_views_visitor_path_created',
  ];
  const current = views.indexes || [];
  const kept = [];
  for (let k = 0; k < current.length; k++) {
    let drop = false;
    for (let r = 0; r < removedIndexes.length; r++) {
      if (String(current[k]).indexOf(removedIndexes[r]) !== -1) { drop = true; break; }
    }
    if (!drop) kept.push(current[k]);
  }
  views.indexes = kept;
  dao.saveCollection(views);
});
