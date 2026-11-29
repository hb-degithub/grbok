/// <reference path="../pb_data/types.d.ts" />

/**
 * 公开作者名片（B16，计划 §16）
 *
 * 背景：users 集合的 listRule/viewRule 只允许「本人或管理员」读取
 * （`id = @request.auth.id || @request.auth.role = "admin" ...`），
 * 因此匿名 `?expand=author` 恒为空 —— 实测 `GET /api/collections/posts/records?expand=author`
 * 返回 `expand: null`，文章页的作者名/头像一直渲染不出来。
 *
 * 为什么不直接放开 users 规则：那会让匿名者批量枚举全部用户记录（含 role/level/created），
 * 与安全修复的口径冲突。这里只暴露展示所需的两个字段，且仅限作者/管理角色。
 *
 * B16 改动：
 *   1. 在 posts 列表/详情响应（`onRecordsListRequest`）里用 `record.mergeExpand`
 *      补 `expand.author = { id, name, avatar }` —— 详情页因此**一次** posts 查询
 *      就拿到正文与作者名片，不再串行 await 第二次 `/api/public/authors/:id`；
 *   2. 原 `GET /api/public/authors/:id` 路由保留：名片数据缺失（旧 PB / 钩子未生效）
 *      时的水合后回退仍用它，字段白名单与 404 语义不变。
 *
 * 约定：
 * - 只读、匿名可用；返回 { id, name, avatar }，不含 email/role/level 等；
 * - name 为空时回退 username，两者都空则不出名片（前端跳过渲染）；
 * - 只对 author / admin / super_admin 角色出名片；reader 与未知角色一律 404 / 不补；
 * - 未找到或角色不符一律 404，不区分原因（避免成为用户存在性 oracle）；
 * - 列表钩子只处理 posts + 显式 `expand=author`，其它集合/请求完全不动；
 * - 任何异常都不得冒泡（作者名片是装饰，不能弄坏文章响应）；
 * - 本文件不注册任何写操作。
 */

routerAdd('GET', '/api/public/authors/:id', (c) => {
  const notFound = { code: 404, message: 'Author not found.', data: {} };

  const rawId = String(c.pathParam('id') || '').trim();
  if (!rawId || rawId.length < 6 || rawId.length > 32) return c.json(404, notFound);

  let record;
  try {
    record = $app.dao().findRecordById('users', rawId);
  } catch (_) {
    return c.json(404, notFound);
  }
  if (!record) return c.json(404, notFound);

  const role = String(record.getString('role') || '');
  if (role !== 'author' && role !== 'admin' && role !== 'super_admin') {
    return c.json(404, notFound);
  }

  const displayName = String(record.getString('name') || record.getString('username') || '').slice(0, 60);
  const avatarFile = String(record.getString('avatar') || '');

  const payload = {
    id: record.id,
    name: displayName,
    avatar: avatarFile
      ? '/api/files/users/' + encodeURIComponent(record.id) + '/' + encodeURIComponent(avatarFile)
      : '',
  };

  c.response().header().set('Cache-Control', 'public, max-age=300');
  return c.json(200, payload);
});

// posts 响应里合并可公开作者名片。PB 0.22 JSVM：回调按源码在请求级 runtime 重新
// eval，看不到文件作用域函数/常量，因此 handler 必须自包含（不用外部变量）。
onRecordsListRequest((e) => {
  try {
    if (!e || !e.collection || e.collection.name !== 'posts') return;
    if (!e.httpContext || typeof e.httpContext.queryParam !== 'function') return;

    // 只在调用方显式请求 expand=author 时补，首页/列表页的普通读取零影响。
    const expandParam = String(e.httpContext.queryParam('expand') || '');
    const expandTokens = expandParam.split(',');
    let wantsAuthor = false;
    for (let i = 0; i < expandTokens.length; i += 1) {
      if (String(expandTokens[i] || '').trim() === 'author') {
        wantsAuthor = true;
        break;
      }
    }
    if (!wantsAuthor) return;

    const records = e.records || [];
    // 同一作者的多篇文章只查一次 users（详情 1 条 / 列表页也不发散查询）。
    const cache = {};
    let dao = null;

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record) continue;

      // 已有真实展开（作者本人 / 管理员能读 users）不覆盖。
      let existing = null;
      try {
        existing = typeof record.expand === 'function' ? record.expand() : null;
      } catch (_) {
        existing = null;
      }
      if (existing && existing.author) continue;

      let authorId = '';
      try {
        authorId = String(record.getString('author') || '').trim();
      } catch (_) {
        authorId = '';
      }
      if (!authorId) continue;

      let card = null;
      if (Object.prototype.hasOwnProperty.call(cache, authorId)) {
        card = cache[authorId];
      } else {
        // 角色 / 名字 / 头像只在服务端判定；只把 id/name/avatar 交回前端。
        try {
          if (!dao) dao = $app.dao();
          const user = dao.findRecordById('users', authorId);
          if (user) {
            const role = String(user.getString('role') || '');
            if (role === 'author' || role === 'admin' || role === 'super_admin') {
              const displayName = String(user.getString('name') || user.getString('username') || '')
                .trim()
                .slice(0, 60);
              if (displayName) {
                const avatarFile = String(user.getString('avatar') || '').trim();
                card = {
                  id: user.id,
                  name: displayName,
                  avatar: avatarFile
                    ? '/api/files/users/' + encodeURIComponent(user.id) + '/' + encodeURIComponent(avatarFile)
                    : '',
                };
              }
            }
          }
        } catch (_) {
          // 记录不存在 / 查询失败：静默跳过，绝不弄坏 posts 响应。
          card = null;
        }
        cache[authorId] = card;
      }
      if (!card) continue;

      try {
        record.mergeExpand({ author: { id: card.id, name: card.name, avatar: card.avatar } });
      } catch (_) {
        // 单条记录 merge 失败不影响同请求的其它文章。
      }
    }
  } catch (_) {
    // 事件结构异常（或任何未知错误）：名片是装饰，回调绝不抛错。
  }
});
