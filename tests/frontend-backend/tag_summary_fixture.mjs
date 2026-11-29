#!/usr/bin/env node
/**
 * B17 标签页 E2E 夹具（2026-11-28 计划第 17 项）。
 *
 * 目标：用隔离的 PocketBase 0.22.48 验证「服务端按标签分组统计」与独立 SQL 一致，
 * 并（在本机生产构建的 SSR 上）记录冷缓存 SSR 等待与返回行数。
 *
 * 夹具规模（刻意覆盖计划要求）：
 * - 206 个标签（>200）；
 * - 130 篇已发布文章 + 15 篇草稿；
 * - 696 条 post_tags 关系（>500；含草稿关系，必须被排除）；
 * - 发布时间只有 4 个取值（大量并列，验证 `published_at DESC, id DESC` 的稳定次序）；
 * - 146 个零篇标签（145 个完全无关系 + 1 个只关联草稿），必须保留且显示 0 篇。
 *
 * 使用（由 harness 启动隔离 PB 后）：
 *   B17_PB_URL=http://127.0.0.1:18093 \
 *   B17_ADMIN_EMAIL=admin@b17.local B17_ADMIN_PASSWORD=... \
 *   B17_DATA_DB=/tmp/b17-pb-data/data.db \
 *   node tests/frontend-backend/tag_summary_fixture.mjs
 *
 * 可选：
 *   B17_SKIP_SEED=1   跳过建表/灌数（数据目录已就绪时）
 *   B17_SSR_ONLY=1    跳过数据库校验，只跑 SSR 页面检查
 *   B17_SSR_URL=http://127.0.0.1:4329  追加 SSR 页面行数/分页/零篇检查与首字节耗时
 */

import { execFileSync } from 'node:child_process';

const PB_URL = (process.env.B17_PB_URL || 'http://127.0.0.1:18093').replace(/\/+$/, '');
const ADMIN_EMAIL = process.env.B17_ADMIN_EMAIL || 'admin@b17.local';
const ADMIN_PASSWORD = process.env.B17_ADMIN_PASSWORD || 'b17-test-pass-123';
const DATA_DB = process.env.B17_DATA_DB || '/tmp/b17-pb-data/data.db';
const SSR_URL = (process.env.B17_SSR_URL || '').replace(/\/+$/, '');
const SKIP_SEED = process.env.B17_SKIP_SEED === '1';
const SSR_ONLY = process.env.B17_SSR_ONLY === '1';
const TAG_PAGE_SIZE = 24;

const TAGS = 206;
const HOT_TAGS = 60;
const PUBLISHED_POSTS = 130;
const DRAFT_POSTS = 15;
const DRAFT_ONLY_TAG_INDEX = 205;

let adminToken = '';

async function req(method, path, body, extraHeaders = {}) {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}), ...extraHeaders };
  const response = await fetch(`${PB_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!response.ok) {
    const error = new Error(`${method} ${path} → HTTP ${response.status}`);
    error.status = response.status;
    error.body = json;
    throw error;
  }
  return json;
}

async function adminLogin() {
  const result = await req('POST', '/api/admins/auth-with-password', {
    identity: ADMIN_EMAIL,
    password: ADMIN_PASSWORD,
  });
  adminToken = result.token;
  return { authorization: adminToken };
}

const ADMIN_HEADERS = () => ({ authorization: adminToken });

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function collectionExists(name) {
  const list = await req('GET', '/api/collections?perPage=200', null, ADMIN_HEADERS());
  return (list.items || []).some((collection) => collection.name === name);
}

async function ensureCollections() {
  if (await collectionExists('tags')) return;
  await req(
    'POST',
    '/api/collections',
    {
      name: 'tags',
      type: 'base',
      schema: [
        { name: 'name', type: 'text', required: true, options: { min: 1, max: 80 } },
        { name: 'slug', type: 'text', required: true, options: { min: 1, max: 100 } },
        { name: 'description', type: 'text', required: false, options: { max: 300 } },
      ],
      listRule: '',
      viewRule: '',
      createRule: null,
      updateRule: null,
      deleteRule: null,
    },
    ADMIN_HEADERS(),
  );

  const posts = await req(
    'POST',
    '/api/collections',
    {
      name: 'posts',
      type: 'base',
      schema: [
        { name: 'title', type: 'text', required: true, options: { min: 1, max: 300 } },
        { name: 'slug', type: 'text', required: true, options: { min: 1, max: 200 } },
        {
          name: 'status',
          type: 'select',
          required: true,
          options: { maxSelect: 1, values: ['draft', 'published', 'archived'] },
        },
        { name: 'published_at', type: 'date', required: false, options: {} },
      ],
      listRule: '',
      viewRule: '',
      createRule: null,
      updateRule: null,
      deleteRule: null,
    },
    ADMIN_HEADERS(),
  );

  const tags = await req('GET', '/api/collections/tags', null, ADMIN_HEADERS());
  await req(
    'POST',
    '/api/collections',
    {
      name: 'post_tags',
      type: 'base',
      schema: [
        {
          name: 'post_id',
          type: 'relation',
          required: true,
          options: { collectionId: posts.id, cascadeDelete: true, minSelect: 0, maxSelect: 1, displayFields: ['title'] },
        },
        {
          name: 'tag_id',
          type: 'relation',
          required: true,
          options: { collectionId: tags.id, cascadeDelete: true, minSelect: 0, maxSelect: 1, displayFields: ['name'] },
        },
      ],
      listRule: '',
      viewRule: '',
      createRule: null,
      updateRule: null,
      deleteRule: null,
    },
    ADMIN_HEADERS(),
  );
}

async function countRecords(collection) {
  const result = await req(
    'GET',
    `/api/collections/${collection}/records?perPage=1&fields=id`,
    null,
    ADMIN_HEADERS(),
  );
  return result.totalItems || 0;
}

/** 发布时间的 4 个并列取值：同时间大量排序必须由 id 兜底。 */
function publishedAtFor(index) {
  return `2026-11-0${(index % 4) + 1} 10:00:00.000Z`;
}

function tagPayload(index) {
  return {
    name: `标签 ${String(index).padStart(3, '0')}`,
    slug: `tag-${String(index).padStart(3, '0')}`,
    description: index < 60 ? `第 ${index} 个热标签` : '零篇标签',
  };
}

async function seed() {
  const existingTags = await countRecords('tags');
  if (existingTags > 0) {
    throw new Error(`隔离数据目录已有 ${existingTags} 个标签；请使用干净数据目录重新启动 PB`);
  }

  const tagIds = await mapLimit(Array.from({ length: TAGS }, (_, i) => i), 16, async (index) => {
    const record = await req('POST', '/api/collections/tags/records', tagPayload(index), ADMIN_HEADERS());
    return record.id;
  });

  const publishedPosts = await mapLimit(Array.from({ length: PUBLISHED_POSTS }, (_, i) => i), 16, async (index) => {
    const record = await req(
      'POST',
      '/api/collections/posts/records',
      {
        title: `已发布文章 ${String(index).padStart(3, '0')}`,
        slug: `post-${String(index).padStart(3, '0')}`,
        status: 'published',
        published_at: publishedAtFor(index),
      },
      ADMIN_HEADERS(),
    );
    return record.id;
  });

  const draftPosts = await mapLimit(Array.from({ length: DRAFT_POSTS }, (_, i) => i), 8, async (index) => {
    const record = await req(
      'POST',
      '/api/collections/posts/records',
      {
        title: `草稿文章 ${String(index).padStart(3, '0')}`,
        slug: `draft-${String(index).padStart(3, '0')}`,
        status: 'draft',
        published_at: publishedAtFor(index),
      },
      ADMIN_HEADERS(),
    );
    return record.id;
  });

  // 130 篇已发布 × 5 个热标签 = 650 条关系；15 篇草稿 × 3 = 45 条必须被排除的关系。
  const pairs = [];
  for (let index = 0; index < publishedPosts.length; index += 1) {
    for (let offset = 0; offset < 5; offset += 1) {
      pairs.push({ tagIndex: (index + offset * 13) % HOT_TAGS, postId: publishedPosts[index] });
    }
  }
  for (let index = 0; index < draftPosts.length; index += 1) {
    for (let offset = 0; offset < 3; offset += 1) {
      pairs.push({ tagIndex: (index * 4 + offset) % HOT_TAGS, postId: draftPosts[index] });
    }
  }
  // 只关联草稿的标签：published 总数必须为 0，且不得出现在汇总接口里。
  pairs.push({ tagIndex: DRAFT_ONLY_TAG_INDEX, postId: draftPosts[0] });

  await mapLimit(pairs, 16, async ({ tagIndex, postId }) => {
    await req(
      'POST',
      '/api/collections/post_tags/records',
      { post_id: postId, tag_id: tagIds[tagIndex] },
      ADMIN_HEADERS(),
    );
    return null;
  });

  return {
    tags: tagIds,
    publishedPosts,
    draftPosts,
    relations: pairs.length,
  };
}

function independentSql(tagIds) {
  const dbPath = DATA_DB;
  const script = `
import json, sqlite3, sys, urllib.parse
db, ids_json = sys.argv[1], sys.argv[2]
ids = json.loads(ids_json)
uri = 'file:' + urllib.parse.quote(db) + '?mode=ro'
con = sqlite3.connect(uri, uri=True)
marks = ','.join('?' * len(ids))
totals = {}
order = []
for tag_id, total in con.execute(
    'SELECT pt.tag_id, COUNT(*) FROM post_tags pt JOIN posts p ON p.id = pt.post_id '
    "WHERE p.status = 'published' AND pt.tag_id IN (" + marks + ') GROUP BY pt.tag_id',
    ids,
):
    totals[tag_id] = int(total)
    order.append(tag_id)
posts = {tag_id: [] for tag_id in totals}
for tag_id, post_id, title, slug, published_at in con.execute(
    'SELECT tag_id, id, title, slug, published_at FROM ('
    '  SELECT pt.tag_id AS tag_id, p.id AS id, p.title AS title, p.slug AS slug, p.published_at AS published_at, '
    '         ROW_NUMBER() OVER (PARTITION BY pt.tag_id ORDER BY p.published_at DESC, p.id DESC) AS rn '
    '  FROM post_tags pt JOIN posts p ON p.id = pt.post_id '
    "  WHERE p.status = 'published' AND pt.tag_id IN (" + marks + ')'
    ') WHERE rn <= 3 ORDER BY tag_id, rn',
    ids,
):
    posts[tag_id].append({'id': post_id, 'title': title, 'slug': slug, 'published_at': published_at})
relations = con.execute('SELECT COUNT(*) FROM post_tags').fetchone()[0]
drafts = con.execute("SELECT COUNT(*) FROM posts WHERE status = 'draft'").fetchone()[0]
published = con.execute("SELECT COUNT(*) FROM posts WHERE status = 'published'").fetchone()[0]
print(json.dumps({'totals': totals, 'posts': posts, 'relations': relations, 'drafts': drafts, 'published': published}))
`;
  const output = execFileSync('python3', ['-c', script, dbPath, JSON.stringify(tagIds)], {
    encoding: 'utf8',
  });
  return JSON.parse(output);
}

function chunk(list, size) {
  const out = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

async function verifySummary() {
  const allTags = await req(
    'GET',
    '/api/collections/tags/records?perPage=500&sort=id&fields=id,name,slug',
  );
  if ((allTags.items || []).length !== TAGS) {
    throw new Error(`标签数不符：期望 ${TAGS}，实际 ${(allTags.items || []).length}`);
  }
  const orderedIds = (allTags.items || []).map((item) => item.id);
  const pages = chunk(orderedIds, TAG_PAGE_SIZE);
  const baseline = independentSql(orderedIds);
  const mismatches = [];
  let groupsSeen = 0;
  let zeroTagsSeen = 0;
  let hookRows = 0;

  for (const [pageIndex, pageIds] of pages.entries()) {
    // 匿名请求：与读者页面同一读取语义。
    const response = await req(
      'GET',
      `/api/public/tag-summary?tagIds=${encodeURIComponent(pageIds.join(','))}`,
    );
    const expected = baseline;
    const actual = new Map((response.groups || []).map((group) => [group.tagId, group]));

    for (const tagId of pageIds) {
      const expectedTotal = expected.totals[tagId] || 0;
      const expectedPosts = (expected.posts[tagId] || []).slice(0, 3);
      const actualGroup = actual.get(tagId) || null;
      const actualTotal = actualGroup ? Number(actualGroup.total) : 0;
      const actualPosts = actualGroup ? actualGroup.posts : [];
      if (actualGroup) {
        groupsSeen += 1;
        hookRows += actualPosts.length;
      }
      if (expectedTotal === 0) {
        zeroTagsSeen += 1;
        if (actualGroup) {
          mismatches.push({ tagId, kind: 'zero-tag-should-be-absent', actualTotal });
        }
        continue;
      }
      if (!actualGroup) {
        mismatches.push({ tagId, kind: 'missing-group', expectedTotal });
        continue;
      }
      if (actualTotal !== expectedTotal) {
        mismatches.push({ tagId, kind: 'total', expectedTotal, actualTotal });
      }
      if (actualPosts.length !== expectedPosts.length) {
        mismatches.push({ tagId, kind: 'post-count', expected: expectedPosts.length, actual: actualPosts.length });
        continue;
      }
      for (let index = 0; index < expectedPosts.length; index += 1) {
        const wanted = expectedPosts[index];
        const got = actualPosts[index];
        if (wanted.id !== got.id || wanted.slug !== got.slug || wanted.title !== got.title) {
          mismatches.push({ tagId, kind: 'post-order', index, wanted, got });
        }
      }
    }

    if (pageIndex === 0) {
      if (expected.relations <= 500) throw new Error(`关系数应 >500，实际 ${expected.relations}`);
      if (expected.published !== PUBLISHED_POSTS) throw new Error(`已发布文章数不符：${expected.published}`);
      if (expected.drafts !== DRAFT_POSTS) throw new Error(`草稿数不符：${expected.drafts}`);
    }
  }

  return {
    mode: 'summary',
    pb: PB_URL,
    tags: orderedIds.length,
    pages: pages.length,
    pageSize: TAG_PAGE_SIZE,
    groupsSeen,
    zeroTagsSeen,
    hookTopRows: hookRows,
    relations: baseline.relations,
    publishedPosts: PUBLISHED_POSTS,
    drafts: DRAFT_POSTS,
    mismatches,
  };
}

const ROW_CLASS = 'border-b border-[var(--sf-line-soft)]';

function countMatches(html, pattern) {
  return (html.match(pattern) || []).length;
}

async function fetchPage(path) {
  const started = process.hrtime.bigint();
  const response = await fetch(`${SSR_URL}${path}`, { redirect: 'manual' });
  const html = await response.text();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return { status: response.status, html, elapsedMs };
}

async function verifySsr(totalPages) {
  const first = await fetchPage('/tags');
  const rows = [];
  let zeroTagsRendered = 0;
  let rowTotal = 0;
  let paginationOk = true;

  for (let page = 1; page <= totalPages; page += 1) {
    const target = page === 1 ? '/tags' : `/tags?page=${page}`;
    const result = page === 1 ? first : await fetchPage(target);
    if (result.status !== 200) throw new Error(`${target} → HTTP ${result.status}`);
    const pageRows = countMatches(result.html, new RegExp(ROW_CLASS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'));
    rowTotal += pageRows;
    zeroTagsRendered += countMatches(result.html, /(?<!\d)0 篇/g);
    if (pageRows !== TAG_PAGE_SIZE && page < totalPages) {
      throw new Error(`${target} 行数 ${pageRows} ≠ ${TAG_PAGE_SIZE}`);
    }
    if (page < totalPages && !result.html.includes(`href="/tags?page=${page + 1}"`)) {
      throw new Error(`${target} 缺少真实下一页链接`);
    }
    if (page > 1 && !result.html.includes('rel="prev"')) paginationOk = false;
    if (page === totalPages && result.html.includes('rel="next"')) paginationOk = false;
    rows.push({ page, rows: pageRows, ms: Math.round(result.elapsedMs * 10) / 10 });
  }

  if (rowTotal !== TAGS) throw new Error(`SSR 标签行合计 ${rowTotal} ≠ ${TAGS}`);
  if (zeroTagsRendered !== TAGS - HOT_TAGS) {
    throw new Error(`SSR 零篇标签数 ${zeroTagsRendered} ≠ ${TAGS - HOT_TAGS}`);
  }
  if (first.html.includes('— 篇')) throw new Error('SSR 出现「— 篇」：汇总接口在准确路径上失败');
  if (!paginationOk) throw new Error('SSR 分页 rel=prev/next 语义不符');

  return {
    mode: 'ssr',
    ssr: SSR_URL,
    firstPaintMs: Math.round(first.elapsedMs * 10) / 10,
    firstPageRows: countMatches(first.html, new RegExp(ROW_CLASS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')),
    pages: rows,
    rowTotal,
    zeroTagsRendered,
    paginationOk,
  };
}

async function main() {
  const output = {};
  if (!SSR_ONLY) {
    await adminLogin();
    if (!SKIP_SEED) {
      if (!(await collectionExists('tags'))) {
        await ensureCollections();
      }
      const seeded = await seed();
      output.seeded = {
        tags: seeded.tags.length,
        publishedPosts: seeded.publishedPosts.length,
        drafts: seeded.draftPosts.length,
        relations: seeded.relations,
      };
    }
    const summary = await verifySummary();
    output.summary = summary;
  }

  if (SSR_URL) {
    const allTags =
      output.summary?.tags ?? 206;
    const totalPages = Math.ceil(allTags / TAG_PAGE_SIZE);
    output.ssr = await verifySsr(totalPages);
  }

  if (!output.summary && !output.ssr) throw new Error('没有可执行的检查（设置 B17_SSR_URL 或去掉 B17_SSR_ONLY）');
  if (output.summary && output.summary.mismatches.length > 0) {
    console.error(JSON.stringify(output, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error('[b17-fixture] failed:', error?.message || error);
  if (error?.body) console.error(JSON.stringify(error.body));
  process.exitCode = 1;
});
