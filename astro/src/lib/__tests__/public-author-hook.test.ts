// @vitest-environment node
/**
 * B16 · 公开作者名片的服务端契约（RED 先写）。
 *
 * 计划 §16（117–121 行）首选「一次服务端查询同时返回已发布文章与可公开作者名/头像」
 * ——由 `pb_hooks/public_author.pb.js` 的 `onRecordsListRequest` 在 posts 响应里补
 * `expand.author`（PB 0.22 JSVM 的 `record.mergeExpand`，已在隔离 0.22.48 实测）。
 *
 * 这里不启动 PocketBase，而是把 hook 源码放进 `node:vm`，注入 routerAdd /
 * onRecordsListRequest / $app 桩，直接验证回调行为：
 *   1. 只处理 posts + 显式 `expand=author`，其它集合/请求绝不改动；
 *   2. 只补 name/avatar（外加稳定 id），绝不泄露 email/role/level；
 *   3. 只对 author / admin / super_admin 角色出名片；
 *   4. 已有真实展开（作者本人 / 管理员）不覆盖；同一作者只查一次；
 *   5. 任何异常都不得冒泡（作者名片是装饰，不能弄坏文章响应）；
 *   6. `/api/public/authors/:id` 路由的字段白名单与 404 语义保持不变。
 *
 * PB 0.22 JSVM 约束：回调按源码在请求级 runtime 重新 eval，看不到文件作用域函数，
 * 因此每个 handler 必须自包含（与 guard_post_fields.pb.js 的约定一致）。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const HOOK_SOURCE = readFileSync(
  new URL('../../../../pb_hooks/public_author.pb.js', import.meta.url),
  'utf8',
);

interface FakeUser {
  id: string;
  role: string;
  name: string;
  username: string;
  avatar: string;
}

class FakeRecord {
  readonly mergeCalls: Array<Record<string, unknown>> = [];
  private expanded: Record<string, unknown>;

  constructor(
    private readonly data: Record<string, unknown>,
    expanded: Record<string, unknown> = {},
  ) {
    this.expanded = { ...expanded };
  }

  getString(key: string): string {
    const value = this.data[key];
    return typeof value === 'string' ? value : '';
  }

  expand(): Record<string, unknown> {
    return this.expanded;
  }

  mergeExpand(patch: Record<string, unknown>): void {
    this.mergeCalls.push(patch);
    this.expanded = { ...this.expanded, ...patch };
  }
}

interface Harness {
  listHandler: (e: Record<string, unknown>) => void;
  routes: Map<string, (c: Record<string, unknown>) => unknown>;
  lookups: Array<{ collection: string; id: string }>;
}

function loadHook(users: FakeUser[], options: { lookupThrows?: boolean } = {}): Harness {
  const routes = new Map<string, (c: Record<string, unknown>) => unknown>();
  const lookups: Array<{ collection: string; id: string }> = [];
  let listHandler: (e: Record<string, unknown>) => void = () => {};

  const sandbox = {
    console,
    encodeURIComponent,
    decodeURIComponent,
    String,
    Object,
    Array,
    JSON,
    routerAdd(method: string, path: string, handler: (c: Record<string, unknown>) => unknown) {
      routes.set(`${method} ${path}`, handler);
    },
    onRecordsListRequest(handler: (e: Record<string, unknown>) => void) {
      listHandler = handler;
    },
    $app: {
      dao() {
        return {
          findRecordById(collection: string, id: string) {
            lookups.push({ collection, id });
            const user = users.find((entry) => entry.id === id);
            if (!user) throw new Error(`sql: no rows in result set (${collection}/${id})`);
            return {
              id: user.id,
              getString(key: string) {
                return typeof (user as unknown as Record<string, unknown>)[key] === 'string'
                  ? String((user as unknown as Record<string, unknown>)[key])
                  : '';
              },
            };
          },
        };
      },
    },
  };

  runInNewContext(HOOK_SOURCE, sandbox);
  return { listHandler, routes, lookups };
}

const AUTHOR: FakeUser = {
  id: 'm0nqn4ces57c7gd',
  role: 'author',
  name: '星野',
  username: 'xingye',
  avatar: '',
};

const AUTHOR_WITH_AVATAR: FakeUser = {
  ...AUTHOR,
  avatar: 'avatar 01.png',
};

const READER: FakeUser = {
  id: 'reader000000001',
  role: 'reader',
  name: '读者',
  username: 'reader',
  avatar: '',
};

function listEvent(records: FakeRecord[], params: Record<string, string>, collection = 'posts') {
  return {
    collection: { name: collection },
    httpContext: {
      queryParam(name: string) {
        return params[name] ?? '';
      },
    },
    records,
  };
}

function postRecord(author: string, extra: Record<string, unknown> = {}) {
  return new FakeRecord({ id: 'post-b16', author, title: 'B16', ...extra });
}

describe('public_author.pb.js · 合并查询（posts 列表补 expand.author）', () => {
  it('posts + expand=author：同一响应补出白名单名片（id/name/avatar）', () => {
    const { listHandler, lookups } = loadHook([AUTHOR]);
    const record = postRecord(AUTHOR.id);

    listHandler(listEvent([record], { expand: 'author' }));

    expect(record.mergeCalls).toHaveLength(1);
    const card = record.mergeCalls[0]?.author as Record<string, unknown>;
    expect(card).toEqual({ id: AUTHOR.id, name: '星野', avatar: '' });
    expect(Object.keys(card).sort()).toEqual(['avatar', 'id', 'name']);
    expect(lookups).toEqual([{ collection: 'users', id: AUTHOR.id }]);
  });

  it('头像文件：返回 /api/files/users/<id>/<file>，不做额外字段展开', () => {
    const { listHandler } = loadHook([AUTHOR_WITH_AVATAR]);
    const record = postRecord(AUTHOR.id);

    listHandler(listEvent([record], { expand: 'author' }));

    expect(record.mergeCalls[0]?.author).toEqual({
      id: AUTHOR.id,
      name: '星野',
      avatar: `/api/files/users/${AUTHOR.id}/avatar%2001.png`,
    });
  });

  it('未显式请求 expand=author 的列表请求完全不改记录（首页/列表页零影响）', () => {
    const { listHandler, lookups } = loadHook([AUTHOR]);
    const record = postRecord(AUTHOR.id);

    listHandler(listEvent([record], {}));
    listHandler(listEvent([record], { expand: 'tags' }));

    expect(record.mergeCalls).toHaveLength(0);
    expect(lookups).toHaveLength(0);
  });

  it('只处理 posts 集合（其它集合即使 expand=author 也不动）', () => {
    const { listHandler, lookups } = loadHook([AUTHOR]);
    const record = postRecord(AUTHOR.id);

    listHandler(listEvent([record], { expand: 'author' }, 'comments'));

    expect(record.mergeCalls).toHaveLength(0);
    expect(lookups).toHaveLength(0);
  });

  it('只对 author/admin/super_admin 出名片；reader 与未知角色一律不补', () => {
    for (const role of ['reader', '', 'editor']) {
      const { listHandler, lookups } = loadHook([{ ...AUTHOR, role }]);
      const record = postRecord(AUTHOR.id);
      listHandler(listEvent([record], { expand: 'author' }));
      expect(record.mergeCalls, `role=${role}`).toHaveLength(0);
      expect(lookups).toHaveLength(1);
    }

    for (const role of ['author', 'admin', 'super_admin']) {
      const { listHandler } = loadHook([{ ...AUTHOR, role }]);
      const record = postRecord(AUTHOR.id);
      listHandler(listEvent([record], { expand: 'author' }));
      expect(record.mergeCalls, `role=${role}`).toHaveLength(1);
    }
  });

  it('已有真实展开（作者本人 / 管理员能读 users）不覆盖', () => {
    const { listHandler, lookups } = loadHook([AUTHOR]);
    const record = new FakeRecord(
      { id: 'post-b16', author: AUTHOR.id },
      { author: { name: '真实展开', avatar: '' } },
    );

    listHandler(listEvent([record], { expand: 'author' }));

    expect(record.mergeCalls).toHaveLength(0);
    expect(lookups).toHaveLength(0);
  });

  it('同一作者的多篇文章只查一次 users（列表页不发散查询）', () => {
    const { listHandler, lookups } = loadHook([AUTHOR]);
    const first = postRecord(AUTHOR.id);
    const second = postRecord(AUTHOR.id);

    listHandler(listEvent([first, second], { expand: 'author' }));

    expect(lookups).toHaveLength(1);
    expect(first.mergeCalls).toHaveLength(1);
    expect(second.mergeCalls).toHaveLength(1);
  });

  it('作者记录不存在 / 查询抛错：静默跳过，回调绝不抛错', () => {
    const { listHandler } = loadHook([]);
    const record = postRecord('missing-author-x');

    expect(() => listHandler(listEvent([record], { expand: 'author' }))).not.toThrow();
    expect(record.mergeCalls).toHaveLength(0);
  });

  it('没有 author 字段 / 事件结构异常也不抛错', () => {
    const { listHandler } = loadHook([AUTHOR]);
    const noAuthor = new FakeRecord({ id: 'post-b16' });

    expect(() => listHandler(listEvent([noAuthor], { expand: 'author' }))).not.toThrow();
    expect(noAuthor.mergeCalls).toHaveLength(0);
    expect(() => listHandler({})).not.toThrow();
    expect(() => listHandler(listEvent([], { expand: 'author' }))).not.toThrow();
  });

  it('name 为空回退 username，两者都空则不出名片（不渲染空白作者）', () => {
    const noName = loadHook([{ ...AUTHOR, name: '', username: 'xingye' }]);
    const fallback = postRecord(AUTHOR.id);
    noName.listHandler(listEvent([fallback], { expand: 'author' }));
    expect((fallback.mergeCalls[0]?.author as Record<string, unknown>).name).toBe('xingye');

    const empty = loadHook([{ ...AUTHOR, name: '', username: '' }]);
    const blank = postRecord(AUTHOR.id);
    empty.listHandler(listEvent([blank], { expand: 'author' }));
    expect(blank.mergeCalls).toHaveLength(0);
  });

  it('mergeExpand 自身失败时不影响同请求的其它文章', () => {
    const { listHandler } = loadHook([AUTHOR]);
    const broken = postRecord(AUTHOR.id);
    (broken as unknown as { mergeExpand: () => void }).mergeExpand = () => {
      throw new Error('merge failed');
    };
    const healthy = postRecord(AUTHOR.id);

    expect(() => listHandler(listEvent([broken, healthy], { expand: 'author' }))).not.toThrow();
    expect(healthy.mergeCalls).toHaveLength(1);
  });
});

describe('public_author.pb.js · /api/public/authors/:id 路由保持', () => {
  function routeHarness(users: FakeUser[]) {
    const { routes } = loadHook(users);
    const handler = routes.get('GET /api/public/authors/:id');
    expect(handler, '公开作者路由必须仍然注册').toBeTruthy();
    return handler!;
  }

  function callRoute(handler: (c: Record<string, unknown>) => unknown, id: string) {
    const headers: Record<string, string> = {};
    const context = {
      pathParam: () => id,
      response: () => ({ header: () => ({ set: (k: string, v: string) => { headers[k] = v; } }) }),
      json: (status: number, body: unknown) => ({ status, body }),
    };
    return { result: handler(context) as { status: number; body: Record<string, unknown> }, headers };
  }

  it('只返回 id/name/avatar，并保留 5 分钟公开缓存', () => {
    const handler = routeHarness([AUTHOR]);
    const { result, headers } = callRoute(handler, AUTHOR.id);

    expect(result.status).toBe(200);
    expect(Object.keys(result.body).sort()).toEqual(['avatar', 'id', 'name']);
    expect(headers['Cache-Control']).toBe('public, max-age=300');
  });

  it('名片缺失 / 角色不符 / id 非法 → 404，不区分原因', () => {
    const handler = routeHarness([{ ...AUTHOR, role: 'reader' }]);
    expect(callRoute(handler, AUTHOR.id).result.status).toBe(404);
    expect(callRoute(handler, 'abc').result.status).toBe(404);
    expect(callRoute(handler, 'missing-author-x').result.status).toBe(404);
  });
});
