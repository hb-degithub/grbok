(function () {
/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// Task 4 统一分析接口。三个端点各自只承担一种职责（设计 §6）：
//   GET /api/analytics/overview   匿名可读的汇总：总量、趋势、单维度排行、
//                                 国家「等级」（永不返回国家级精确数）
//   GET /api/analytics/drilldown  admin / super_admin 且 requireAdminStepUp 的
//                                 对象下钻（分页、稳定排序、精确聚合）
//   GET /api/analytics/export     同一鉴权要求的有界 CSV（≤10000 聚合行）
//
// 鉴权矩阵不复用只检查 role 的 stats_lib.isAdminRequest：overview 允许匿名 +
// all 角色；drilldown/export 先 401（匿名）再 requireAdminStepUp（403）再校验
// role 恰好为 admin/super_admin。所有实现都在 pb_hooks/lib/analytics_query.js。
//
// 注意：PB 0.22 JSVM 的 routerAdd 回调按源码字符串在请求级 runtime 重新 eval，
// 访问不到本 IIFE 的闭包变量，因此 handler 内 require（与 pb_hooks/stats_track.pb.js
// 顶部注释一致）。

routerAdd('GET', '/api/analytics/overview', function (e) {
  return require(__hooks + '/lib/analytics_query.js').overview(e);
}, $apis.bodyLimit(4096));

routerAdd('GET', '/api/analytics/drilldown', function (e) {
  return require(__hooks + '/lib/analytics_query.js').drilldown(e);
}, $apis.bodyLimit(4096));

routerAdd('GET', '/api/analytics/export', function (e) {
  return require(__hooks + '/lib/analytics_query.js').exportCsv(e);
}, $apis.bodyLimit(4096));
})();
