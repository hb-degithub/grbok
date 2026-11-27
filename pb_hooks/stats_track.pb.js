(function () {
/// <reference path="../pb_local/pb/pb_data/types.d.ts" />

// 访问统计：track-view 采集 + blog-stats 聚合 + 每日日结/受保护清理。
// 隐私：不存原始 IP，visitor_hash 使用服务端 HMAC 并按日轮换；
// 任何端点都不返回 visitor_hash 或单条记录，只出聚合数字。
//
// 注意：PB 0.22 JSVM 的 routerAdd/cronAdd 回调按源码字符串在请求级 runtime
// 里重新 eval，访问不到本 IIFE 的闭包变量，因此 handler 必须自包含 ——
// 全部逻辑在 pb_hooks/lib/ 里，回调内 require（与 blog_auth.pb.js 一致）。

routerAdd('POST', '/api/track-view', function (e) {
  return require(__hooks + '/lib/stats_lib.js').trackView(e);
}, $apis.bodyLimit(4096));

routerAdd('GET', '/api/blog-stats', function (e) {
  return require(__hooks + '/lib/stats_lib.js').blogStats(e);
}, $apis.bodyLimit(4096));

routerAdd('GET', '/api/friend-link-stats', function (e) {
  return require(__hooks + '/lib/stats_lib.js').friendLinkStats(e);
});

// Task 3：唯一的分析调度（日结回填 + 受保护清理），只保留这一个清理入口。
// 旧 page-views-retention-cleanup 已删除：它没有水位/日结证明，若与日结并行，
// 会在汇总之前删掉仍需要的原始事件。回调保持自包含：不引用 IIFE 闭包变量，
// 顺序、进程内重入锁与失败安全日志都在 stats_lib.runAnalyticsDailyFinalize 中。
cronAdd('analytics-daily-finalize', '17 3 * * *', function () {
  require(__hooks + '/lib/stats_lib.js').runAnalyticsDailyFinalize(Date.now());
});
})();
