(function () {
  // 作者可编辑自己的文章，但不能转移归属或伪造计数。
  //
  // PB 0.22.48 实测（scripts/test-post-authoring.mjs，真实隔离实例）：
  //   * record 请求事件没有 e.auth（恒为 null），只读 e.auth 会把所有集合账号
  //     当成匿名：作者新建报 400 "Invalid post author."，集合管理员同样被拒。
  //   * 集合账号在 $apis.requestInfo(e.httpContext).authRecord；原生管理员在
  //     requestInfo.admin / httpContext.get('admin')。
  //   * posts.createRule 自 20260812110000 起用 @request.data.author，规则先于
  //     本钩子执行：作者新建时请求体必须带 author=自己；本钩子再把归属与计数
  //     钉成服务端值（规则与钩子同时生效，见 A1 契约测试）。
  //
  // PB 0.22 JSVM 约定：hook 回调可能在请求级 runtime 重新 eval，看不到 IIFE
  // 内的辅助函数，因此每个 handler 自包含（与 guard_user_role.pb.js 一致）。
  //
  // 回滚：恢复旧实现即可；旧实现只依赖 e.auth，会让普通后台账号再次 400。
  onRecordBeforeCreateRequest(function (e) {
    if (!e.record) throw new BadRequestError('Invalid post.');

    var authRecord = null;
    var admin = null;
    try {
      if (typeof $apis !== 'undefined' && e.httpContext) {
        var info = $apis.requestInfo(e.httpContext);
        if (info) {
          if (info.authRecord) authRecord = info.authRecord;
          if (info.admin) admin = info.admin;
        }
      }
    } catch (_) {}
    try { if (!admin && e.httpContext) admin = e.httpContext.get('admin') || null; } catch (_) {}
    try { if (!authRecord && e.httpContext) authRecord = e.httpContext.get('authRecord') || null; } catch (_) {}

    var role = '';
    try { role = authRecord ? String(authRecord.get('role') || '').trim() : ''; } catch (_) {}
    var isAdmin = !!admin || role === 'admin' || role === 'super_admin';

    if (!isAdmin) {
      if (!authRecord || !authRecord.id) throw new BadRequestError('Invalid post author.');
      e.record.set('author', authRecord.id);
      e.record.set('views', 0);
      e.record.set('likes', 0);
    }
    if (typeof e.next === 'function') e.next();
  }, 'posts');

  onRecordBeforeUpdateRequest(function (e) {
    if (!e.record || !e.record.id) throw new BadRequestError('Invalid post.');

    var authRecord = null;
    var admin = null;
    try {
      if (typeof $apis !== 'undefined' && e.httpContext) {
        var info = $apis.requestInfo(e.httpContext);
        if (info) {
          if (info.authRecord) authRecord = info.authRecord;
          if (info.admin) admin = info.admin;
        }
      }
    } catch (_) {}
    try { if (!admin && e.httpContext) admin = e.httpContext.get('admin') || null; } catch (_) {}
    try { if (!authRecord && e.httpContext) authRecord = e.httpContext.get('authRecord') || null; } catch (_) {}

    var role = '';
    try { role = authRecord ? String(authRecord.get('role') || '').trim() : ''; } catch (_) {}
    var isAdmin = !!admin || role === 'admin' || role === 'super_admin';

    if (!isAdmin) {
      var stored = $app.dao().findRecordById('posts', e.record.id);
      e.record.set('author', stored.get('author'));
      e.record.set('views', stored.getInt('views') || 0);
      e.record.set('likes', stored.getInt('likes') || 0);
    }
    if (typeof e.next === 'function') e.next();
  }, 'posts');
})();
