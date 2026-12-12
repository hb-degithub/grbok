(function () {
/// <reference path="../pb_data/types.d.ts" />

// 文章发布、更新、撤稿或删除后自动刷新阿里云 ESA 边缘缓存（仅在涉及 published 状态时触发）。
// 具体实现与容错逻辑在 pb_hooks/lib/cache_auto_purge.js，失败绝不阻塞文章写入。

onRecordAfterCreateRequest((e) => {
  try {
    require(__hooks + '/lib/cache_auto_purge.js').handlePostRequest('create', e && e.record);
  } catch (_) {}
}, 'posts');

onRecordAfterUpdateRequest((e) => {
  try {
    require(__hooks + '/lib/cache_auto_purge.js').handlePostRequest('update', e && e.record);
  } catch (_) {}
}, 'posts');

onRecordAfterDeleteRequest((e) => {
  try {
    require(__hooks + '/lib/cache_auto_purge.js').handlePostRequest('delete', e && e.record);
  } catch (_) {}
}, 'posts');
})();
