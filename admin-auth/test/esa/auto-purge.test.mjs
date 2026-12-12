import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '../../..');

function loadAutoPurge({ env = {}, configCreds = null, gatewayPurge = null } = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'pb_hooks/lib/cache_auto_purge.js'), 'utf8');
  const module = { exports: {} };
  const logs = [];
  const errors = [];
  const sandbox = {
    module,
    exports: module.exports,
    console: {
      log: (...args) => logs.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
    },
    $os: {
      getenv(name) {
        return env[name] ?? '';
      },
    },
    require(id) {
      if (id === './cache_esa_config.js') {
        return { resolve: () => configCreds };
      }
      if (id === './cache_esa_gateway.js') {
        return {
          purge: gatewayPurge || (() => ({ taskId: 'task-default-1' })),
        };
      }
      throw new Error('Unexpected require: ' + id);
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'pb_hooks/lib/cache_auto_purge.js' });
  return { mod: module.exports, logs, errors };
}

function fakeRecord(fields, prevFields = null) {
  return {
    getString(name) {
      return fields[name] == null ? '' : String(fields[name]);
    },
    originalCopy() {
      return prevFields ? fakeRecord(prevFields) : null;
    },
  };
}

test('buildPostPurgeUrls covers list/index/feed/sitemap (with and without trailing slash) and post slugs', () => {
  const { mod } = loadAutoPurge();
  const urls = mod.buildPostPurgeUrls(['hello-world', '中文 slug', 'hello-world'], 'https://hlydwz.com/');
  assert.ok(urls.includes('https://hlydwz.com/'));
  assert.ok(urls.includes('https://hlydwz.com/posts'));
  assert.ok(urls.includes('https://hlydwz.com/posts/'));
  assert.ok(urls.includes('https://hlydwz.com/tags'));
  assert.ok(urls.includes('https://hlydwz.com/archive'));
  assert.ok(urls.includes('https://hlydwz.com/feed.xml'));
  assert.ok(urls.includes('https://hlydwz.com/sitemap-index.xml'));
  assert.ok(urls.includes('https://hlydwz.com/sitemap-posts.xml'));
  assert.ok(urls.includes('https://hlydwz.com/posts/hello-world'));
  assert.ok(urls.includes('https://hlydwz.com/posts/' + encodeURIComponent('中文 slug')));
  assert.equal(new Set(urls).size, urls.length, 'urls must be deduplicated');

  // Localhost / non-https origins must never be sent to Aliyun ESA
  assert.deepEqual(Array.from(mod.buildPostPurgeUrls(['a'], 'http://127.0.0.1:4321')), []);
  assert.deepEqual(Array.from(mod.buildPostPurgeUrls(['a'], 'https://localhost:4321')), []);
});

test('extractPurgeSlugs skips draft-only writes and captures published transitions and slug renames', () => {
  const { mod } = loadAutoPurge();

  assert.equal(mod.extractPurgeSlugs('create', fakeRecord({ status: 'draft', slug: 'd1' })), null);
  assert.deepEqual(Array.from(mod.extractPurgeSlugs('create', fakeRecord({ status: 'published', slug: 'p1' }))), ['p1']);

  assert.equal(
    mod.extractPurgeSlugs('update', fakeRecord({ status: 'draft', slug: 'd1' }), fakeRecord({ status: 'draft', slug: 'd1' })),
    null,
  );
  assert.deepEqual(
    Array.from(mod.extractPurgeSlugs('update', fakeRecord({ status: 'published', slug: 'p1' }), fakeRecord({ status: 'draft', slug: 'p1' }))),
    ['p1'],
  );
  assert.deepEqual(
    Array.from(mod.extractPurgeSlugs('update', fakeRecord({ status: 'draft', slug: 'p1' }), fakeRecord({ status: 'published', slug: 'p1' }))),
    ['p1'],
  );
  assert.deepEqual(
    Array.from(mod.extractPurgeSlugs('update', fakeRecord({ status: 'published', slug: 'new-slug' }), fakeRecord({ status: 'published', slug: 'old-slug' }))),
    ['old-slug', 'new-slug'],
  );

  assert.equal(mod.extractPurgeSlugs('delete', fakeRecord({ status: 'draft', slug: 'd1' })), null);
  assert.deepEqual(Array.from(mod.extractPurgeSlugs('delete', fakeRecord({ status: 'published', slug: 'p1' }))), ['p1']);
});

test('purgePosts submits file purge, records task, respects opt-out/local skip, and never throws on upstream failure', () => {
  const calls = [];
  const tasks = [];
  const { mod } = loadAutoPurge({
    env: {
      MAIL_GATEWAY_INTERNAL_URL: 'http://admin-auth:8787',
      PUBLIC_SITE_URL: 'https://hlydwz.com',
    },
    gatewayPurge(creds, type, urls) {
      calls.push({ creds, type, urls });
      return { taskId: 'esa-task-123' };
    },
  });

  const ok = mod.purgePosts(['my-post'], {
    source: 'auto:post_create',
    recordTask: (fields) => tasks.push(fields),
  });
  assert.equal(ok.status, 'submitted');
  assert.equal(ok.taskId, 'esa-task-123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'file');
  assert.ok(calls[0].urls.includes('https://hlydwz.com/posts'));
  assert.ok(calls[0].urls.includes('https://hlydwz.com/posts/my-post'));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'submitted');
  assert.equal(tasks[0].source, 'auto:post_create');

  // Opt-out via env
  const disabled = mod.purgePosts(['my-post'], {
    getenv: (k) => (k === 'ESA_AUTO_PURGE_ENABLED' ? 'false' : 'http://admin-auth:8787'),
    recordTask: () => { throw new Error('must not write task when disabled'); },
  });
  assert.equal(disabled.status, 'skipped');
  assert.equal(disabled.reason, 'disabled');

  // Missing gateway URL (local/CI tests) skips cleanly
  const noGw = mod.purgePosts(['my-post'], {
    getenv: () => '',
    recordTask: () => { throw new Error('must not write task without gateway'); },
  });
  assert.equal(noGw.status, 'skipped');
  assert.equal(noGw.reason, 'no_gateway_url');

  // Upstream failure is caught, logged, and never blocks post write
  const failTasks = [];
  const failed = mod.purgePosts(['my-post'], {
    gatewayPurge() {
      const err = new Error('upstream down');
      err.code = 'ESA_UPSTREAM_ERROR';
      throw err;
    },
    recordTask: (fields) => failTasks.push(fields),
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'ESA_UPSTREAM_ERROR');
  assert.equal(failTasks.length, 1);
  assert.equal(failTasks[0].status, 'rejected');
  assert.equal(failTasks[0].message, 'ESA_UPSTREAM_ERROR');
});
