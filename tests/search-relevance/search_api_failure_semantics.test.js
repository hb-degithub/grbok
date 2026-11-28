'use strict';

// R3 审查修正回归：/api/search 的失败语义（受控 DAO 失败，无外部依赖）。
//
// 背景（R3 审查 Important）：
//   1. `pb_hooks/search_api.pb.js` 把四级文章查询和标签查询都包在局部 try/catch 里，
//      只 `console.error` 后继续。于是 DAO 抛错时接口仍返回 200 + 空/半截结果，
//      前端看到的是“没有找到”，把后端故障伪装成正常的空结果。
//   2. `total` 计数失败时降级为 `results.length`，把“被 limit 截断的展示条数”
//      伪装成“完整匹配数”，前端会因此显示一个看似完整的错误计数。
//   3. `seen = {}` 继承 `Object.prototype`：id 为 `constructor` / `__proto__`
//      等原型键时会被误判为“已收录”而静默丢弃（PB 正常 id 不会长这样，
//      属防御性修复，但逻辑上确实会丢记录）。
//
// 本测试用 vm 沙箱加载真实的 hook 源码，只替换 `routerAdd` / `$app.dao()` /
// `arrayOf` / `DynamicModel`，因此不需要 PocketBase 进程也能稳定复现三类故障：
//   - 任一级文章 DAO 抛错  -> 必须 500 `{ error: 'SEARCH_FAILED' }`，不得 200；
//   - 标签 DAO 抛错        -> 同样 500（不得返回缺标签的半截 200）；
//   - 计数 SQL 抛错        -> 必须 500（不得把 total 降为 results.length）；
//   - 正常路径             -> 200，total 来自计数、分级顺序不变、重复 id 去重；
//   - 原型键 id            -> 不得被 `seen` 静默丢弃（seen 必须是 null 原型）。

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var repoRoot = path.resolve(__dirname, '..', '..');
// 默认测当前工作树；SEARCH_API_SOURCE 可指向历史 revision 的 hook，
// 用于演示 RED（修复前 200 伪成功）而不必切换工作树。
var sourcePath = process.env.SEARCH_API_SOURCE
  ? path.resolve(process.env.SEARCH_API_SOURCE)
  : path.join(repoRoot, 'pb_hooks', 'search_api.pb.js');
var source = fs.readFileSync(sourcePath, 'utf8');

var MIN_QUERY = '缓存';

function record(id, fields) {
  var data = Object.assign({ id: id }, fields || {});
  return {
    getString: function (key) {
      var value = data[key];
      return value === undefined || value === null ? '' : String(value);
    },
  };
}

function post(id, title, publishedAt, extra) {
  return record(id, Object.assign({
    title: title,
    slug: id,
    content: extra && extra.content !== undefined ? extra.content : '<p>正文</p>',
    excerpt: extra && extra.excerpt !== undefined ? extra.excerpt : '摘要',
    published_at: publishedAt,
  }, extra || {}));
}

function tag(id, name, slug, description) {
  return record(id, { name: name, slug: slug, description: description || '' });
}

/**
 * 加载 hook 源码到 vm 沙箱，返回 /api/search 的 handler 与调用器。
 *
 * handlers：
 *   findRecordsByFilter({ collection, filter, sort, limit, offset, params })
 *       -> 数组；抛 Error 表示 DAO 失败。
 *   count() -> { posts, tags } | Error
 */
function loadSearch(handlers) {
  var routes = {};
  var errors = [];
  var countCalls = 0;

  var sandbox = {
    routerAdd: function (method, routePath, handler) {
      routes[routePath] = handler;
    },
    console: {
      error: function () {
        errors.push(Array.prototype.join.call(arguments, ' '));
      },
      log: function () {},
    },
    $app: {
      dao: function () {
        return {
          findRecordsByFilter: function (collection, filter, sort, limit, offset, params) {
            var records = handlers.findRecordsByFilter({
              collection: collection,
              filter: filter,
              sort: sort,
              limit: limit,
              offset: offset,
              params: params,
            });
            return Array.isArray(records) ? records : [];
          },
          db: function () {
            return {
              newQuery: function () {
                return {
                  bind: function () {
                    return this;
                  },
                  all: function (rows) {
                    countCalls += 1;
                    var value = handlers.count();
                    if (value instanceof Error) throw value;
                    rows.push(value);
                  },
                };
              },
            };
          },
        };
      },
    },
    arrayOf: function () {
      return [];
    },
    DynamicModel: function (fields) {
      Object.assign(this, fields || {});
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'search_api.pb.js' });

  assert.ok(routes['/api/search'], 'search route must be registered');

  function invoke(q, limit) {
    var captured = null;
    var handler = routes['/api/search'];
    var c = {
      queryParam: function (name) {
        if (name === 'q') return q;
        if (name === 'limit') return limit === undefined ? '10' : String(limit);
        return null;
      },
      json: function (status, body) {
        captured = { status: status, body: body };
        return captured;
      },
    };
    handler(c);
    assert.ok(captured, 'handler must write a JSON response');
    return captured;
  }

  return { invoke: invoke, errors: errors, countCalls: function () { return countCalls; } };
}

// vm 沙箱里的对象来自另一个 realm，deepStrictEqual 会因原型不同而失败，
// 比较前统一 JSON 归一化到宿主 realm。
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function resultIds(body) {
  return (body.results || []).map(function (item) {
    return item.id;
  });
}

function assertServerFailure(response, label) {
  assert.notStrictEqual(
    response.status,
    200,
    label + ': DAO failure must not be reported as a fake 200 success (got 200 with ' +
      JSON.stringify(response.body) + ')',
  );
  assert.strictEqual(response.status, 500, label + ': expected HTTP 500, got ' + response.status);
  assert.deepStrictEqual(
    plain(response.body),
    { error: 'SEARCH_FAILED' },
    label + ': 500 body must be the stable { error: SEARCH_FAILED } contract',
  );
}

function assertOk(response, label) {
  assert.strictEqual(response.status, 200, label + ': expected 200, got ' + response.status);
  assert.ok(Array.isArray(response.body.results), label + ': results must be an array');
}

var checks = 0;
function pass(name) {
  checks += 1;
  process.stdout.write('PASS ' + name + '\n');
}

// ---------------------------------------------------------------------------
// 1) 任一级文章 DAO 抛错：必须 500，不得 200 伪空结果
// ---------------------------------------------------------------------------
(function firstTierFailure() {
  var hook = loadSearch({
    findRecordsByFilter: function () {
      throw new Error('dao exploded');
    },
    count: function () {
      return { posts: 0, tags: 0 };
    },
  });
  assertServerFailure(hook.invoke(MIN_QUERY, 10), 'exact-tier DAO failure');
  pass('exact-tier DAO failure returns 500 SEARCH_FAILED (not fake empty 200)');
})();

(function laterTierFailureAfterPartialCollection() {
  // 精确级成功、标题级失败：绝不能把已收的半截结果当成 200 返回。
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      if (args.filter.indexOf('title = ') !== -1) {
        return [post('p-exact', MIN_QUERY, '2024-01-01 00:00:00.000Z')];
      }
      if (args.filter.indexOf('title~') !== -1) {
        throw new Error('title tier exploded');
      }
      return [];
    },
    count: function () {
      return { posts: 3, tags: 0 };
    },
  });
  assertServerFailure(hook.invoke(MIN_QUERY, 10), 'title-tier DAO failure after partial results');
  pass('later tier DAO failure discards partial results and returns 500');
})();

(function tagTierFailure() {
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      if (args.collection === 'tags') throw new Error('tags dao exploded');
      return [];
    },
    count: function () {
      return { posts: 0, tags: 0 };
    },
  });
  assertServerFailure(hook.invoke(MIN_QUERY, 10), 'tag DAO failure');
  pass('tag DAO failure returns 500 instead of a posts-only partial 200');
})();

// ---------------------------------------------------------------------------
// 2) total 计数失败：不得降级为 results.length
// ---------------------------------------------------------------------------
(function countFailure() {
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      if (args.filter.indexOf('title = ') !== -1) {
        return [post('p-exact', MIN_QUERY, '2024-01-01 00:00:00.000Z')];
      }
      return [];
    },
    count: function () {
      throw new Error('count sql exploded');
    },
  });
  var response = hook.invoke(MIN_QUERY, 10);
  assertServerFailure(response, 'count SQL failure');
  pass('count failure returns 500 instead of total = results.length');
})();

// ---------------------------------------------------------------------------
// 3) 正常路径不被过度修正：total 来自计数、分级顺序、去重、limit 截断
// ---------------------------------------------------------------------------
(function happyPath() {
  var exactPost = post('p-exact', MIN_QUERY, '2024-01-01 00:00:00.000Z');
  var titlePost = post('p-title', MIN_QUERY + '淘汰策略', '2026-09-01 00:00:00.000Z');
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      if (args.collection === 'tags') return [];
      if (args.filter.indexOf('title = ') !== -1) return [exactPost];
      if (args.filter.indexOf('title~') !== -1) return [titlePost, exactPost]; // 重复 id 必须去重
      if (args.filter.indexOf('excerpt~') !== -1) return [post('p-excerpt', '摘要样例', '2026-11-15 00:00:00.000Z')];
      if (args.filter.indexOf('content~') !== -1) return [post('p-body', '正文样例', '2026-11-12 00:00:00.000Z')];
      return [];
    },
    count: function () {
      // 完整匹配数远大于 limit：total 必须是 7，不能是 results.length。
      return { posts: 7, tags: 0 };
    },
  });

  var response = hook.invoke(MIN_QUERY, 2);
  assertOk(response, 'happy path');
  assert.strictEqual(response.body.total, 7, 'happy path: total must come from the count query');
  assert.strictEqual(response.body.query, MIN_QUERY, 'happy path: query echo unchanged');
  assert.deepStrictEqual(
    plain(resultIds(response.body)),
    ['p-exact', 'p-title'],
    'happy path: exact tier first, duplicates deduped, limit applied after ranking',
  );
  assert.strictEqual(hook.countCalls(), 1, 'happy path: count query runs exactly once');
  pass('happy path keeps exact-first ranking, dedupe, limit and counted total');
})();

// ---------------------------------------------------------------------------
// 4) seen 必须是 null 原型：原型键 id 不得被静默丢弃
// ---------------------------------------------------------------------------
(function prototypeKeyId() {
  var weird = post('constructor', MIN_QUERY, '2024-01-01 00:00:00.000Z');
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      if (args.collection === 'tags') return [];
      if (args.filter.indexOf('title = ') !== -1) return [weird];
      return [];
    },
    count: function () {
      return { posts: 1, tags: 0 };
    },
  });
  var response = hook.invoke(MIN_QUERY, 10);
  assertOk(response, 'prototype-key id');
  assert.deepStrictEqual(
    plain(resultIds(response.body)),
    ['constructor'],
    'record with a prototype-key id must not be silently dropped by seen lookup',
  );
  pass('prototype-key ids are not dropped (seen uses a null-prototype map)');
})();

// ---------------------------------------------------------------------------
// 5) 含反斜杠的查询词：不触发 PB 参数化精确查询（0.22.48 fexpr 会解析失败），
//    改由标题包含批次的 JS 提升兜底，且仍然是 200 而不是被吞成空结果。
// ---------------------------------------------------------------------------
(function backslashExactBindingFallback() {
  var filters = [];
  var backslashTitle = 'a' + String.fromCharCode(92) + 'b'; // a\b
  var hook = loadSearch({
    findRecordsByFilter: function (args) {
      filters.push({ collection: args.collection, filter: args.filter });
      if (args.collection === 'tags') return [];
      if (args.filter.indexOf('title~') !== -1) {
        return [post('p-bs', backslashTitle, '2024-01-01 00:00:00.000Z')];
      }
      return [];
    },
    count: function () {
      return { posts: 1, tags: 0 };
    },
  });
  var response = hook.invoke(backslashTitle, 10);
  assertOk(response, 'backslash term');
  var usedExactParam = filters.some(function (entry) {
    return entry.filter.indexOf('{:exactTitle}') !== -1;
  });
  assert.strictEqual(
    usedExactParam,
    false,
    'backslash terms must skip {:exactTitle} binding (PB 0.22.48 fexpr parse failure)',
  );
  assert.deepStrictEqual(
    plain(resultIds(response.body)),
    ['p-bs'],
    'exact title containing a backslash must be promoted from the title-contains tier',
  );
  pass('backslash terms skip param exact binding and still promote exact titles');
})();

// ---------------------------------------------------------------------------
// 5) 源码守卫：不得重新引入吞错 / 伪 total / 普通对象 seen
// ---------------------------------------------------------------------------
(function sourceGuards() {
  assert.ok(
    source.indexOf('Object.create(null)') !== -1,
    'seen must be created with Object.create(null)',
  );
  assert.ok(
    !/const seen = \{\s*\}/.test(source),
    'seen must not be a plain {} object',
  );
  assert.ok(
    source.indexOf('total = results.length') === -1,
    'total must never degrade to results.length',
  );
  assert.ok(
    !/catch \(e\) \{\s*console\.error\('搜索(?:文章|标签)失败:/.test(source),
    'article/tag DAO failures must not be swallowed into a 200 response',
  );
  pass('source guards: null-prototype seen, no fake total, no swallowed DAO errors');
})();

process.stdout.write('PASS search_api failure semantics (' + checks + ' checks)\n');
