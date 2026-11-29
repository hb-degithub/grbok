/// <reference path="../../../pb_local/pb/pb_data/types.d.ts" />

// A1 身份解析探针 —— 仅测试实例加载。
//
// 目的：在真实 PB 0.22.48 的 record 请求事件里同时记录
//   * e.auth（旧 hook 依赖的字段）
//   * e.httpContext.get('authRecord') / get('admin')
//   * $apis.requestInfo(e.httpContext).auth / .authRecord / .admin
// 从而用实测证据证明「普通后台账号为什么被拒」，而不是靠源码猜测。
//
// 文件名以 aa_ 开头：PB 按目录顺序加载 hooks，探针先于
// guard_post_fields.pb.js 执行，这样即使被测 hook 抛错也能留下身份证据。
//
// PB 0.22 JSVM 陷阱：回调在请求级 runtime 重新 eval，看不到 IIFE 闭包，
// 因此两个 handler 各自完全自包含（helper 定义在 handler 体内）。
(function () {
  onRecordBeforeCreateRequest(function (e) {
    function safeId(value) {
      try { return value && value.id ? String(value.id) : null; } catch (_) { return null; }
    }
    function safeEmail(value) {
      try {
        if (!value) return '';
        if (typeof value.getString === 'function') return String(value.getString('email') || '');
        return String(value.email || '');
      } catch (_) { return ''; }
    }
    var payload = {
      op: 'create',
      recordId: '',
      eAuthId: null,
      contextAdmin: false,
      contextAuthRecordId: null,
      contextAuthId: null,
      infoAvailable: false,
      infoKeys: '',
      infoAuthId: null,
      infoAuthEmail: '',
      infoAuthRecordId: null,
      infoAuthRecordEmail: '',
      infoAdminEmail: '',
      infoError: '',
    };
    try { payload.recordId = e.record && e.record.id ? String(e.record.id) : ''; } catch (_) {}
    try { payload.eAuthId = safeId(e.auth); } catch (_) {}
    try {
      if (e.httpContext && typeof e.httpContext.get === 'function') {
        payload.contextAdmin = !!e.httpContext.get('admin');
        payload.contextAuthRecordId = safeId(e.httpContext.get('authRecord'));
        payload.contextAuthId = safeId(e.httpContext.get('auth'));
      }
    } catch (_) {}
    try {
      if (typeof $apis !== 'undefined' && e.httpContext) {
        var info = $apis.requestInfo(e.httpContext);
        payload.infoAvailable = !!info;
        if (info) {
          try { payload.infoKeys = Object.keys(info).join(','); } catch (_) { payload.infoKeys = '(keys unavailable)'; }
          try { payload.infoAuthId = safeId(info.auth); } catch (_) {}
          try { payload.infoAuthEmail = safeEmail(info.auth); } catch (_) {}
          try { payload.infoAuthRecordId = safeId(info.authRecord); } catch (_) {}
          try { payload.infoAuthRecordEmail = safeEmail(info.authRecord); } catch (_) {}
          try { payload.infoAdminEmail = safeEmail(info.admin); } catch (_) {}
        }
      }
    } catch (err) {
      try { payload.infoError = String(err); } catch (_) { payload.infoError = 'requestInfo failed'; }
    }
    try { console.log('[post-authoring-probe] ' + JSON.stringify(payload)); } catch (_) {}
  }, 'posts');

  onRecordBeforeUpdateRequest(function (e) {
    function safeId(value) {
      try { return value && value.id ? String(value.id) : null; } catch (_) { return null; }
    }
    function safeEmail(value) {
      try {
        if (!value) return '';
        if (typeof value.getString === 'function') return String(value.getString('email') || '');
        return String(value.email || '');
      } catch (_) { return ''; }
    }
    var payload = {
      op: 'update',
      recordId: '',
      eAuthId: null,
      contextAdmin: false,
      contextAuthRecordId: null,
      contextAuthId: null,
      infoAvailable: false,
      infoKeys: '',
      infoAuthId: null,
      infoAuthEmail: '',
      infoAuthRecordId: null,
      infoAuthRecordEmail: '',
      infoAdminEmail: '',
      infoError: '',
    };
    try { payload.recordId = e.record && e.record.id ? String(e.record.id) : ''; } catch (_) {}
    try { payload.eAuthId = safeId(e.auth); } catch (_) {}
    try {
      if (e.httpContext && typeof e.httpContext.get === 'function') {
        payload.contextAdmin = !!e.httpContext.get('admin');
        payload.contextAuthRecordId = safeId(e.httpContext.get('authRecord'));
        payload.contextAuthId = safeId(e.httpContext.get('auth'));
      }
    } catch (_) {}
    try {
      if (typeof $apis !== 'undefined' && e.httpContext) {
        var info = $apis.requestInfo(e.httpContext);
        payload.infoAvailable = !!info;
        if (info) {
          try { payload.infoKeys = Object.keys(info).join(','); } catch (_) { payload.infoKeys = '(keys unavailable)'; }
          try { payload.infoAuthId = safeId(info.auth); } catch (_) {}
          try { payload.infoAuthEmail = safeEmail(info.auth); } catch (_) {}
          try { payload.infoAuthRecordId = safeId(info.authRecord); } catch (_) {}
          try { payload.infoAuthRecordEmail = safeEmail(info.authRecord); } catch (_) {}
          try { payload.infoAdminEmail = safeEmail(info.admin); } catch (_) {}
        }
      }
    } catch (err) {
      try { payload.infoError = String(err); } catch (_) { payload.infoError = 'requestInfo failed'; }
    }
    try { console.log('[post-authoring-probe] ' + JSON.stringify(payload)); } catch (_) {}
  }, 'posts');
})();
