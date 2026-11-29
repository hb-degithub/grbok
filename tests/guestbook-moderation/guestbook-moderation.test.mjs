// B9 真实 PocketBase 0.22.48 回归：留言创建时的审核字段归属、pending/show 落库与管理员审核回写。
//
// 运行：node --test tests/guestbook-moderation/guestbook-moderation.test.mjs
// 口径（计划 2026-11-28-backend-reliability-and-performance.md 第 71–75 行）：
//   * ai_moderated / ai_verdict / ai_reason 由服务端初始化；
//   * 客户端传入的 status / ai_* 不得覆盖；
//   * 普通留言落库 pending，管理员创建直接 show；
//   * 管理员审核入口写回真实 verdict / reason / status；
//   * 通过 PB 原生记录 API 与后台列表核对落库字段。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GuestbookHarness } from './harness.mjs';

const FORGED = {
  status: 'show',
  ai_moderated: true,
  ai_verdict: 'approve',
  ai_reason: '客户端伪造的审核结论',
};

describe('B9 留言审核字段（真实 PB 0.22.48）', () => {
  /** @type {GuestbookHarness} */
  let h;

  before(async () => {
    h = new GuestbookHarness();
    await h.start();
  });

  after(async () => {
    if (h) await h.stop();
  });

  async function createAsReader(content, extra = FORGED) {
    await h.resetRate();
    const response = await h.createGuestbook({
      nickname: 'B9 Reader',
      content,
      token: h.users.reader.token,
      extra,
    });
    assert.equal(response.status, 200, `reader create failed: ${response.status} ${response.text}`);
    return response.json;
  }

  test('客户端伪造 ai_* / status 被服务端覆盖：普通留言落库 pending 且审核字段为空', async () => {
    const created = await createAsReader('B9 伪造字段留言');

    assert.equal(created.status, 'pending', '普通留言必须进入待审核');
    assert.equal(created.ai_moderated, false, 'ai_moderated 必须由服务端初始化为 false');
    assert.equal(created.ai_verdict, '', 'ai_verdict 必须由服务端清空');
    assert.equal(created.ai_reason, '', 'ai_reason 必须由服务端清空');

    const native = await h.nativeRecord(created.id);
    assert.equal(native.status, 'pending', '落库 status 必须是 pending');
    assert.equal(native.ai_moderated, false, '落库 ai_moderated 必须是 false');
    assert.equal(native.ai_verdict, '', '落库 ai_verdict 必须是空');
    assert.equal(native.ai_reason, '', '落库 ai_reason 必须是空');

    // 后台列表（原生 admin）必须能看到这条待审记录及同样的字段。
    const adminRows = await h.nativeList(`id = "${created.id}"`);
    assert.equal(adminRows.length, 1, '后台列表应看到待审留言');
    assert.equal(adminRows[0].status, 'pending');
    assert.equal(adminRows[0].ai_moderated, false);

    // super_admin 视角（listRule 放行管理员）也应看到 pending。
    const adminView = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records?filter=${encodeURIComponent(`id = "${created.id}"`)}`,
      { token: h.users.superAdmin.token },
    );
    assert.equal(adminView.status, 200, adminView.text);
    assert.equal(adminView.json.items.length, 1, '管理员列表必须包含待审留言');

    // 匿名读取仍只能看到 show：pending 不得公开。
    const anonymous = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records/${encodeURIComponent(created.id)}`,
    );
    assert.equal(anonymous.status, 404, 'pending 留言不得匿名读取');
  });

  test('客户端只提交必填 status=pending 时，ai_* 仍由服务端写入默认值', async () => {
    // PB 0.22 在 before-create 钩子之前校验 required 字段，status 必须由请求携带；
    // 这里刻意不提交任何 ai_*，验证服务端初始化而不是依赖客户端补齐。
    const created = await createAsReader('B9 省略字段留言', { status: 'pending' });
    assert.equal(created.status, 'pending');
    assert.equal(created.ai_moderated, false);
    assert.equal(created.ai_verdict, '');
    assert.equal(created.ai_reason, '');

    const native = await h.nativeRecord(created.id);
    assert.equal(native.ai_moderated, false);
    assert.equal(native.ai_verdict, '');
    assert.equal(native.ai_reason, '');
  });

  test('管理员创建直接 show，审核字段仍由服务端初始化', async () => {
    await h.resetRate();
    const headers = await h.mintStepUp(h.users.superAdmin);
    const response = await h.createGuestbook({
      nickname: 'B9 Admin',
      content: 'B9 管理员直发',
      token: h.users.superAdmin.token,
      headers,
      extra: FORGED,
    });
    assert.equal(response.status, 200, `admin create failed: ${response.status} ${response.text}`);
    const created = response.json;
    assert.equal(created.status, 'show', '管理员创建必须直接公开');
    assert.equal(created.ai_moderated, false, '管理员创建也不得接受客户端 ai_moderated');
    assert.equal(created.ai_verdict, '', '管理员创建也不得接受客户端 ai_verdict');
    assert.equal(created.ai_reason, '', '管理员创建也不得接受客户端 ai_reason');

    const native = await h.nativeRecord(created.id);
    assert.equal(native.status, 'show');
    assert.equal(native.ai_moderated, false);
    assert.equal(native.ai_verdict, '');
    assert.equal(native.ai_reason, '');

    const anonymous = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records/${encodeURIComponent(created.id)}`,
    );
    assert.equal(anonymous.status, 200, '直接公开留言必须可匿名读取');
    assert.equal(anonymous.json.status, 'show');
  });

  test('管理员审核入口写入真实 approve 结论并公开留言', async () => {
    const created = await createAsReader('B9 待审核的正常留言');
    const before = h.ai.requests.length;

    const moderated = await h.moderateGuestbook(created.id);
    assert.equal(moderated.status, 200, `moderate failed: ${moderated.status} ${moderated.text}`);
    assert.equal(moderated.json.verdict, 'approve', moderated.text);
    assert.equal(moderated.json.reason, '正常交流', moderated.text);
    assert.equal(moderated.json.status, 'show', moderated.text);
    assert.equal(h.ai.requests.length, before + 1, '审核入口必须真实调用一次 AI');

    const native = await h.nativeRecord(created.id);
    assert.equal(native.ai_moderated, true, '真实审核后 ai_moderated=true');
    assert.equal(native.ai_verdict, 'approve', '真实审核结论必须落库');
    assert.equal(native.ai_reason, '正常交流', '真实审核理由必须落库');
    assert.equal(native.status, 'show', 'approve 后状态必须公开');

    const anonymous = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records/${encodeURIComponent(created.id)}`,
    );
    assert.equal(anonymous.status, 200, 'approve 后必须可匿名读取');
    // #49 回归：匿名单条与列表视图绝不得暴露 ai_moderated / ai_verdict / ai_reason
    assert.equal('ai_moderated' in anonymous.json, false, '匿名详情不得暴露 ai_moderated');
    assert.equal('ai_verdict' in anonymous.json, false, '匿名详情不得暴露 ai_verdict');
    assert.equal('ai_reason' in anonymous.json, false, '匿名详情不得暴露 ai_reason');

    const anonymousList = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records?filter=${encodeURIComponent(`id = "${created.id}"`)}`,
    );
    assert.equal(anonymousList.status, 200, anonymousList.text);
    assert.equal(anonymousList.json.items.length, 1);
    assert.equal('ai_moderated' in anonymousList.json.items[0], false, '匿名列表不得暴露 ai_moderated');
    assert.equal('ai_verdict' in anonymousList.json.items[0], false, '匿名列表不得暴露 ai_verdict');
    assert.equal('ai_reason' in anonymousList.json.items[0], false, '匿名列表不得暴露 ai_reason');

    // 管理员视角仍需看到完整 AI 审核字段
    const adminList = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records?filter=${encodeURIComponent(`id = "${created.id}"`)}`,
      { token: h.users.superAdmin.token },
    );
    assert.equal(adminList.status, 200, adminList.text);
    assert.equal(adminList.json.items[0].ai_moderated, true);
    assert.equal(adminList.json.items[0].ai_verdict, 'approve');
    assert.equal(adminList.json.items[0].ai_reason, '正常交流');
  });

  test('管理员审核入口写入真实 spam 结论并隐藏留言', async () => {
    const created = await createAsReader('B9_SPAM 这是一条广告');

    const moderated = await h.moderateGuestbook(created.id);
    assert.equal(moderated.status, 200, `moderate failed: ${moderated.status} ${moderated.text}`);
    assert.equal(moderated.json.verdict, 'spam', moderated.text);
    assert.equal(moderated.json.reason, '包含广告关键词', moderated.text);
    assert.equal(moderated.json.status, 'hidden', moderated.text);

    const native = await h.nativeRecord(created.id);
    assert.equal(native.ai_moderated, true);
    assert.equal(native.ai_verdict, 'spam');
    assert.equal(native.ai_reason, '包含广告关键词');
    assert.equal(native.status, 'hidden', 'spam 后状态必须隐藏');

    const anonymous = await h.request(
      'GET',
      `/api/collections/guestbook_messages/records/${encodeURIComponent(created.id)}`,
    );
    assert.equal(anonymous.status, 404, 'spam 后不得匿名读取');
  });
});
