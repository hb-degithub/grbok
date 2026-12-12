(function () {
  /// <reference path="../pb_data/types.d.ts" />

  // A2（2026-11-28 后端可靠性计划 §2）定时发布：
  // 只消费 posts.scheduled_at（UTC），发布判定在事务内重读，撤稿/归档不可复活。
  //
  // ── 数据语义 ─────────────────────────────────────────────────────────────
  //   * scheduled_at：可空 date，仅表示「未来某个 UTC 时刻自动发布」，由本文件 cron 消费；
  //     发布成功时**同一事务**清空它，并把计划时刻写进 published_at（展示/归档/RSS 继续读它）。
  //   * published_at：不改语义。旧实现把它同时当发布时间和排期时间；新实现不再把它当排期，
  //     因此历史「draft + 过去的 published_at」不会被自动公开（可能是已撤稿或错过排期，
  //     需人工核对后转入 scheduled_at，清单见 .superpowers/sdd/reports/A2-report.md）。
  //
  // ── 判定规则（每条都在事务内重读后重新判定，候选查询只是缩小范围）─────────
  //   1. status === "draft"：published / archived 一律跳过；撤稿（published→draft）不会
  //      因为 published_at 还在过去而被复活（本实现根本不看 published_at）。
  //   2. scheduled_at 非空且 <= now（UTC）：比较用 PB 的 "YYYY-MM-DD HH:MM:SS.sssZ" 格式，
  //      与服务器 TZ（生产 Asia/Shanghai）无关；中国时间只在前端展示时换算。
  //   3. 事务内再次校验 1、2：候选选出后若被并发撤稿/改期/删除，绝不发布。
  //   4. 幂等：发布后 status=published 且 scheduled_at 为空，下一轮候选查询不再命中；
  //      并发运行由 SQLite 写锁 + 事务内重读兜底，审计日志因此至多一条。
  //
  // ── 写路径不变量（模型级，覆盖 API / 后台 / AI 直接 DAO 写入）──────────────
  //   status !== "draft" 时 scheduled_at 必须为空；否则「已发布/已归档还留着排期」的脏数据
  //   会在下一次撤稿后复活。onModelBeforeCreate/Update 在 DAO 层执行，AI 发文等
  //   「绕过 request 钩子」的写入同样会被规范。
  //
  // ── PB 0.22.48 JSVM 实测约束（与 guard_post_fields.pb.js / monitor_probe.pb.js 一致）──
  //   * 本文件作为 pb_hooks 加载时没有 module（不能直接写 module.exports），
  //     但在 cron / request runtime 里被 require 时有 module，故用 typeof 守卫导出。
  //   * cron 回调与模型钩子在请求级 runtime 重新 eval，看不到本文件的闭包与 helper，
  //     也看不到 cronAdd/routerAdd，因此回调内统一 require 本文件复用实现。
  //   * 因此：任何 handler 都不引用 IIFE 内的局部函数（只调用 require 返回值）。
  //
  // ── 回滚 ─────────────────────────────────────────────────────────────────
  //   上线：先停旧 cron（旧实现会公开历史 draft+published_at），再执行 scheduled_at 迁移，
  //         最后切换本文件；中间态（字段已加、旧代码仍在）安全，旧代码忽略新字段。
  //   回退：先停本 cron，导出 scheduled_at 清单（见 A2-report.md），再部署旧代码；
  //         旧代码不会看新字段，也不会把新排期变成发布任务。不要用旧 cron 直接接管。

  var BATCH_SIZE = 100;
  var MAX_BATCHES = 10; // 单轮最多 1000 条，避免积压时长时间占用写锁
  var SCHEDULE_BATCH_SORT = 'scheduled_at';
  var SCHEDULE_FILTER =
    'status = "draft" && scheduled_at != "" && scheduled_at <= {:now}';

  // ── UTC 工具（ES5；goja 不保证 ES6 方法）────────────────────────────────

  function pad2(value) {
    var text = String(value);
    return text.length < 2 ? '0' + text : text;
  }

  function pad3(value) {
    var text = String(value);
    while (text.length < 3) text += '0';
    return text.slice(0, 3);
  }

  /** Date → PocketBase 存储的 UTC 空格格式 "YYYY-MM-DD HH:MM:SS.sssZ"。 */
  function dateToPbUtc(date) {
    return date.toISOString().replace('T', ' ');
  }

  /**
   * 归一化任意时间输入为 PB UTC 格式；空值/非法值返回 ''。
   *
   * 接受：Date、ISO（含 T，可带 Z 或 ±HH:MM 偏移）、PB 空格格式、
   * 无秒/无毫秒的 "YYYY-MM-DD HH:MM"（按 UTC 解释，与数据库内部格式一致）。
   * 不接受本地时区推断：无时区标记的时间一律按 UTC 处理，避免服务器 TZ 影响判定。
   */
  function normalizeUtc(value) {
    if (value === null || value === undefined || value === '') return '';

    if (Object.prototype.toString.call(value) === '[object Date]') {
      return isNaN(value.getTime()) ? '' : dateToPbUtc(value);
    }

    var text = String(value).replace(/^\s+|\s+$/g, '');
    if (!text) return '';

    // 1) PB 内部格式（可能带 Z，也可能只有日期/分钟）。
    var storage = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?\s*(Z)?$/.exec(text);
    if (storage) {
      return storage[1] + '-' + storage[2] + '-' + storage[3] + ' '
        + storage[4] + ':' + storage[5] + ':' + (storage[6] || '00')
        + '.' + pad3(storage[7] || '0') + 'Z';
    }

    // 2) 带时区偏移的 ISO：交给 Date 解析后统一转 UTC。
    var parsed = new Date(text);
    if (!isNaN(parsed.getTime())) return dateToPbUtc(parsed);
    return '';
  }

  /** 仅日期（无时间）的输入按 UTC 零点处理，避免被 Date 当作本地时间。 */
  function normalizeUtcOrEmpty(value) {
    var text = value === null || value === undefined ? '' : String(value).replace(/^\s+|\s+$/g, '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text + ' 00:00:00.000Z';
    return normalizeUtc(value);
  }

  // ── 写路径不变量 ─────────────────────────────────────────────────────────

  /** status !== "draft" ⇒ scheduled_at 必须为空（模型级，DAO 直接写入也会执行）。 */
  function applyScheduleInvariant(record) {
    if (!record) return false;
    var status = '';
    try {
      status = String(record.getString('status') || '');
    } catch (_) {
      status = '';
    }
    if (!status || status === 'draft') return false;

    var scheduled = '';
    try {
      scheduled = String(record.getString('scheduled_at') || '');
    } catch (_) {
      scheduled = '';
    }
    if (!scheduled) return false;
    try {
      record.set('scheduled_at', '');
      return true;
    } catch (_) {
      return false;
    }
  }

  // ── 定时发布 ─────────────────────────────────────────────────────────────

  function writeAudit(dao, recordId, title) {
    // 审计失败不影响发布（与旧实现一致的 best-effort 语义）。
    try {
      var collection = dao.findCollectionByNameOrId('audit_logs');
      var safeTitle = String(title || '').slice(0, 450);
      var log = new Record(collection, {
        actor: 'system',
        action: 'scheduled_publish',
        target_collection: 'posts',
        target_id: recordId,
        summary: '定时发布自动触发: ' + safeTitle,
        ip: '',
        user_agent: 'pocketbase-cron',
      });
      dao.saveRecord(log);
    } catch (err) {
      console.error(
        '[scheduled-publish] operation=audit id=' + recordId
        + ' result=SKIPPED detail=' + String(err && err.message || err).slice(0, 160),
      );
    }
  }

  /**
   * 扫描到期排期并逐条发布；返回摘要供 cron 日志与测试断言。
   *
   * options.now：测试/补跑用的固定时钟（UTC/ISO/Date 均可）；缺省取当前 UTC。
   * 每条记录独立事务：单条失败只累加 failed，不影响其它到期文章，失败记录保持草稿待下轮。
   */
  function runScheduledPublish(options) {
    var opts = options || {};
    var rawNow = opts.now === undefined ? new Date() : opts.now;
    var now = normalizeUtc(rawNow);
    if (!now) throw new Error('scheduled-publish: invalid now value: ' + String(rawNow));

    var dao = $app.dao();
    var summary = {
      job: 'scheduled_publish',
      now: now,
      candidates: 0,
      published: [],
      skipped: 0,
      failed: 0,
    };
    var attempted = {};

    for (var batch = 0; batch < MAX_BATCHES; batch++) {
      var candidates = dao.findRecordsByFilter(
        'posts',
        SCHEDULE_FILTER,
        SCHEDULE_BATCH_SORT,
        BATCH_SIZE,
        0,
        { now: now },
      );
      if (!candidates || candidates.length === 0) break;

      var progressed = false;
      for (var i = 0; i < candidates.length; i++) {
        var recordId = String(candidates[i].id || '');
        if (!recordId || attempted[recordId]) continue;
        attempted[recordId] = true;
        summary.candidates += 1;

        var outcome = ''; // published | skipped
        var publishedTitle = '';
        try {
          dao.runInTransaction(function (txDao) {
            var record = null;
            try {
              record = txDao.findRecordById('posts', recordId);
            } catch (notFound) {
              // 候选选出后被删除：跳过。其它 DAO/数据库错误必须抛出去计为 failed，
              // 让下一轮重试，而不是把故障伪装成「无记录」。
              var detail = String(notFound && notFound.message || notFound);
              if (!/not found|no rows/i.test(detail)) throw notFound;
              record = null;
            }
            if (!record) {
              outcome = 'skipped';
              return;
            }

            // ★ 关键：不使用候选记录的状态/排期，事务内重读后重新判定。
            var status = '';
            try {
              status = String(record.getString('status') || '');
            } catch (_) {
              status = '';
            }
            var due = '';
            try {
              due = normalizeUtcOrEmpty(record.getString('scheduled_at'));
            } catch (_) {
              due = '';
            }
            if (status !== 'draft' || !due || due > now) {
              outcome = 'skipped';
              return;
            }

            publishedTitle = String(record.getString('title') || '');
            record.set('published_at', due);
            record.set('status', 'published');
            record.set('scheduled_at', '');
            txDao.saveRecord(record);
            outcome = 'published';
          });
        } catch (err) {
          summary.failed += 1;
          console.error(
            '[scheduled-publish] operation=publish id=' + recordId
            + ' result=ERROR detail=' + String(err && err.message || err).slice(0, 200),
          );
          continue;
        }

        if (outcome === 'published') {
          summary.published.push(recordId);
          progressed = true;
          writeAudit(dao, recordId, publishedTitle);
        } else {
          summary.skipped += 1;
        }
      }

      // 本轮没有任何实际发布：候选集合不会缩小，继续分页只会重复同一批。
      if (!progressed) break;
    }

    return summary;
  }

  // ── Hook 注册 ────────────────────────────────────────────────────────────

  // 1) 每分钟检查到期排期。回调在请求级 runtime 重新 eval，必须 require 本文件。
  if (typeof cronAdd === 'function') {
    cronAdd('scheduled-publish', '* * * * *', function () {
      try {
        var summary = require(__hooks + '/scheduled_publish.pb.js').runScheduledPublish();
        if (summary.published.length > 0) {
          console.log(
            '[scheduled-publish] operation=cron now=' + summary.now
            + ' published=' + summary.published.length
            + ' skipped=' + summary.skipped
            + ' failed=' + summary.failed,
          );
          try {
            var dao = $app.dao();
            var slugs = [];
            for (var p = 0; p < summary.published.length; p++) {
              try {
                var rec = dao.findRecordById('posts', summary.published[p]);
                var slug = String(rec.getString('slug') || rec.id || '').trim();
                if (slug) slugs.push(slug);
              } catch (_) {}
            }
            require(__hooks + '/lib/cache_auto_purge.js').purgePosts(slugs, {
              source: 'auto:scheduled_publish',
            });
          } catch (_) {}
        }
      } catch (err) {
        console.error(
          '[scheduled-publish] operation=cron result=ERROR detail='
          + String(err && err.message || err).slice(0, 200),
        );
      }
    });
  }

  // 2) 模型级不变量：API / 后台 / AI 直接 DAO 写入都要清除与状态冲突的排期。
  if (typeof onModelBeforeCreate === 'function') {
    onModelBeforeCreate(function (e) {
      try {
        require(__hooks + '/scheduled_publish.pb.js').applyScheduleInvariant(e && e.model);
      } catch (err) {
        // 钩子自身失败不得阻断正常发文：只记录，保存继续。
        console.error(
          '[scheduled-publish] operation=invariant-create result=ERROR detail='
          + String(err && err.message || err).slice(0, 160),
        );
      }
    }, 'posts');
  }
  if (typeof onModelBeforeUpdate === 'function') {
    onModelBeforeUpdate(function (e) {
      try {
        require(__hooks + '/scheduled_publish.pb.js').applyScheduleInvariant(e && e.model);
      } catch (err) {
        console.error(
          '[scheduled-publish] operation=invariant-update result=ERROR detail='
          + String(err && err.message || err).slice(0, 160),
        );
      }
    }, 'posts');
  }

  // 3) 仅供内部（cron / 测试夹具 / 同目录 require）复用；pb_hooks 加载时没有 module。
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      runScheduledPublish: runScheduledPublish,
      applyScheduleInvariant: applyScheduleInvariant,
      normalizeUtc: normalizeUtc,
      SCHEDULE_FILTER: SCHEDULE_FILTER,
    };
  }
})();
