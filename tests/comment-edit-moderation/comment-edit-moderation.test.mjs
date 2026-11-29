// A4 真实 PocketBase 0.22.48 回归：评论正文修改后的复审、净化、事务与防重复回复。
//
// 运行：node scripts/test-comment-edit-moderation.mjs --pb /tmp/o2-verify-tools/pb/pocketbase
//
// 口径（与计划 2026-11-28-backend-reliability-and-performance.md 第 40–44 行一致）：
//   * 正文确实变化的评论必须重新走清洗/长度/垃圾内容/禁词判断；
//   * 已批准评论在开启人工审核或 AI 审核时立即转为 pending，并从 public_comments 消失；
//   * 待审核保持待审核；垃圾保持垃圾；已删除拒绝编辑（稳定错误码）且不复活；
//   * 既有可信策略（Lv3+ 免审核、审核关闭）明确保留已批准状态；
//   * 正文、编辑时间、状态与 AI 字段在同一事务内更新，失败保留原文；
//   * 已有 AI 子评论时 ai_replied 保持一致，编辑后不得产生第二条回复；
//   * 正文未变化时不得重置审核状态/AI 字段。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { CommentEditHarness, errorCodeOf } from './harness.mjs';

describe('A4 评论编辑复审（真实 PB 0.22.48）', () => {
  /** @type {CommentEditHarness} */
  let h;
  let reader;
  let trusted;

  before(async () => {
    h = new CommentEditHarness();
    await h.start();
    reader = h.users.reader;
    trusted = h.users.trusted;
  });

  after(async () => {
    if (h) await h.stop();
  });

  async function freshPost(title) {
    return h.createPost({ title: title || 'A4 编辑复审文章' });
  }

  /**
   * 夹具 DAO 直接造一条评论（绕过创建钩子，可控 status/deleted/AI 字段），
   * 并预先写入一次性验证码，供后续编辑身份校验使用。
   */
  async function seedComment(post, {
    user = reader,
    content = 'A4 原始正文',
    status = 'approved',
    deleted = false,
    aiModerated = true,
    aiVerdict = 'approve',
    aiReason = 'fixture verdict',
    aiReplied = false,
  } = {}) {
    const created = await h.createDaoComment({
      postId: post.id,
      content,
      authorName: user.name,
      authorEmail: user.email,
      authorUserId: user.id,
      status,
      deleted,
      aiModerated,
      aiVerdict,
      aiReason,
      aiReplied,
    });
    return created.id;
  }

  /** 每次编辑都重新发一次验证码（验证码一次性），再走受保护编辑端点。 */
  async function editAs(id, content, user = reader) {
    await h.issueCode(user.email);
    return h.editComment({ id, content, email: user.email });
  }

  async function publicItem(postId, commentId) {
    const items = await h.publicComments(postId);
    return items.find((item) => item.id === commentId) || null;
  }

  test('编辑已批准评论：立即转为待审核并从 public_comments 消失', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 pending after edit');
    const id = await seedComment(post);
    assert.ok(await publicItem(post.id, id), '编辑前已批准评论应公开');

    const response = await editAs(id, 'A4 编辑后的新正文');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);
    assert.equal(response.json.status, 'pending', '响应必须告知实际审核状态');

    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'pending', '已批准评论编辑后必须重新审核');
    assert.equal(raw.content, 'A4 编辑后的新正文');
    assert.equal(raw.edited, true);
    assert.ok(raw.editedAt, '编辑时间必须落库');
    assert.equal(raw.aiModerated, false, '历史 AI 判定必须失效');
    assert.equal(raw.aiVerdict, '');
    assert.equal(raw.aiReason, '');
    assert.equal(await publicItem(post.id, id), null, '待审核评论必须立即从 public_comments 消失');
  });

  test('正文修改重新做 HTML 净化和审核字段重置', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 sanitize');
    const id = await seedComment(post, { content: 'A4 净化前正文' });

    const response = await editAs(id, 'Hi <script>alert(1)</script><b>world</b><img src=x onerror=alert(2)>');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);

    const raw = await h.rawComment(id);
    assert.equal(raw.content, 'Hi alert(1)world', '必须按不动点剥离全部 HTML 标签');
    assert.ok(!raw.content.includes('<'), '落库正文不得残留尖括号');
    assert.ok(!raw.content.toLowerCase().includes('<script'), '落库正文不得残留 script 标签');
    assert.ok(!raw.content.toLowerCase().includes('onerror='), '落库正文不得残留事件属性');
    assert.equal(raw.status, 'pending');
    assert.equal(raw.aiModerated, false);
    assert.equal(raw.aiVerdict, '');
  });

  test('垃圾评论编辑后保持垃圾：不复活、不改判、AI 判定失效', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 spam stays hidden');
    const id = await seedComment(post, { content: 'A4 spam 原文', status: 'spam', aiVerdict: 'spam', aiReason: 'spam content' });
    assert.equal(await publicItem(post.id, id), null, '垃圾评论本来就不公开');

    const response = await editAs(id, 'A4 spam 编辑后正文');
    assert.equal(response.status, 200, `垃圾评论应允许修改正文: ${response.status} ${response.text}`);

    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'spam', '人工/系统标记的垃圾状态不得因作者编辑而改变');
    assert.equal(raw.deleted, false);
    assert.equal(raw.aiModerated, false, '正文变化后历史 AI 判定必须失效');
    assert.equal(raw.aiVerdict, '');
    assert.equal(raw.aiReason, '');
    assert.equal(await publicItem(post.id, id), null, '垃圾评论编辑后不得自动公开');
  });

  test('已删除评论编辑被业务拒绝，正文与删除标记不变且不复活', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 deleted rejected');
    const id = await seedComment(post, { content: 'A4 已删除原文', deleted: true });

    const response = await editAs(id, 'A4 试图复活正文');
    assert.equal(response.status, 400, `已删除评论编辑应为 400: ${response.status} ${response.text}`);
    assert.equal(errorCodeOf(response.json), 'COMMENT_EDIT_DELETED', '必须返回稳定错误码 COMMENT_EDIT_DELETED');

    const raw = await h.rawComment(id);
    assert.equal(raw.content, 'A4 已删除原文', '失败请求必须保留原文');
    assert.equal(raw.deleted, true);
    assert.equal(raw.status, 'approved', '删除标记与审核状态不得被编辑改动');
    assert.equal(await publicItem(post.id, id), null, '已删除评论不得因编辑重新公开');
  });

  test('事务失败时正文、状态与 AI 字段整体回滚（保留原文）', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 transaction rollback');
    const id = await seedComment(post, { content: 'A4 事务前正文' });

    // 触发器只在“该评论转为 pending”的 UPDATE 上失败：旧实现不更新 status，
    // 因此 RED 阶段这条编辑会返回 200，正好暴露正文与状态没有同一事务。
    await h.installFailTrigger(id);
    let response;
    try {
      response = await editAs(id, 'A4 不应落库的新正文');
      assert.notEqual(response.status, 200, `强制失败时不得返回成功: ${response.status} ${response.text}`);
      assert.ok(response.status >= 400, `强制失败必须是错误响应: ${response.status}`);
    } finally {
      await h.dropFailTrigger();
    }

    const raw = await h.rawComment(id);
    assert.equal(raw.content, 'A4 事务前正文', '事务失败必须保留原文');
    assert.equal(raw.status, 'approved', '事务失败不得留下 pending 中间态');
    assert.equal(raw.edited, false, '事务失败不得留下编辑标记');
    assert.equal(raw.aiModerated, true, '事务失败不得先清空 AI 字段');
    assert.equal(raw.aiVerdict, 'approve');
    const item = await publicItem(post.id, id);
    assert.ok(item, '失败后评论应保持原公开状态');
    assert.equal(item.content, 'A4 事务前正文');

    // 移除触发器后同一编辑成功，证明失败来自注入点而非权限/验证码。
    const retry = await editAs(id, 'A4 恢复后的新正文');
    assert.equal(retry.status, 200, `恢复后编辑应成功: ${retry.status} ${retry.text}`);
    assert.equal((await h.rawComment(id)).status, 'pending');
  });

  test('已有 AI 子评论时编辑保持 ai_replied，worker 不会产生第二条回复', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 single AI reply');
    // 可信作者：编辑后保持公开，worker 才可能进入“是否再次回复”的判断。
    const id = await seedComment(post, {
      user: trusted,
      content: 'A4 已有 AI 回复的评论',
      aiReplied: false,
      aiModerated: true,
      aiVerdict: 'approve',
    });
    const aiChild = await h.createDaoComment({
      postId: post.id,
      parentId: id,
      content: 'A4 AI 旧回复',
      isAi: true,
      status: 'approved',
      aiModerated: true,
      aiVerdict: 'approve',
      aiReplied: true,
      authorEmail: '',
    });

    const response = await editAs(id, 'A4 编辑后的新正文', trusted);
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);

    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'approved', '可信作者（Lv3）策略应保留已批准状态');
    assert.equal(raw.aiReplied, true, '既有 AI 子评论必须让 ai_replied 保持一致');
    assert.equal(raw.aiVerdict, '', '正文变化后历史审核结论失效');

    const children = await h.listComments(`parent_id = "${id}" && is_ai = true`);
    assert.equal(children.items.length, 1, `AI 回复必须只有一条: ${children.totalItems}`);
    assert.equal(children.items[0].id, aiChild.id);

    const worker = await h.workerReply(id);
    assert.equal(worker.outcome, 'skipped', `worker 不应再次回复: ${JSON.stringify(worker)}`);
    assert.equal(worker.reason, 'state', '跳过原因必须来自已处理状态');
    const after = await h.listComments(`parent_id = "${id}" && is_ai = true`);
    assert.equal(after.items.length, 1, 'worker 处理后仍只有一条 AI 回复');
  });

  test('可信作者（Lv3）保留已批准，非信任作者转待审核（同一策略口径）', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 trusted policy');
    const trustedId = await seedComment(post, { user: trusted, content: 'A4 可信作者原文' });
    const readerId = await seedComment(post, { content: 'A4 普通作者原文' });

    const trustedEdit = await editAs(trustedId, 'A4 可信作者新正文', trusted);
    assert.equal(trustedEdit.status, 200, `可信作者编辑失败: ${trustedEdit.status} ${trustedEdit.text}`);
    assert.equal((await h.rawComment(trustedId)).status, 'approved', 'Lv3+ 免审核的既有可信策略应保留');
    assert.ok(await publicItem(post.id, trustedId), '可信作者编辑后仍公开新正文');

    const readerEdit = await editAs(readerId, 'A4 普通作者新正文');
    assert.equal(readerEdit.status, 200, `普通作者编辑失败: ${readerEdit.status} ${readerEdit.text}`);
    assert.equal((await h.rawComment(readerId)).status, 'pending', '非信任作者编辑后必须重新审核');
    assert.equal(await publicItem(post.id, readerId), null);
  });

  test('关闭人工审核且 AI 关闭：已批准评论编辑后仍公开', async () => {
    await h.setSetting('comment_moderation', false);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 moderation off');
    const id = await seedComment(post, { content: 'A4 关闭审核原文' });

    const response = await editAs(id, 'A4 关闭审核新正文');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);
    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'approved', '审核关闭时不应无故把公开评论打入待审核');
    const item = await publicItem(post.id, id);
    assert.ok(item, '编辑后应保持公开');
    assert.equal(item.content, 'A4 关闭审核新正文');
  });

  test('开启 AI 审核（assist）时非信任作者编辑转待审核并清除 ai_moderated', async () => {
    await h.setSetting('comment_moderation', false);
    await h.setAi({ commentMode: 'assist' });
    const post = await freshPost('A4 ai moderation');
    const id = await seedComment(post, {
      content: 'A4 AI 审核原文',
      aiModerated: true,
      aiVerdict: 'approve',
      aiReason: 'looks fine',
    });

    const response = await editAs(id, 'A4 AI 审核新正文');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);
    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'pending', 'AI 审核档位开启时非信任作者必须重新进入待审核');
    assert.equal(raw.aiModerated, false, '必须允许 AI worker 按新正文重新审核');
    assert.equal(raw.aiVerdict, '');
    assert.equal(await publicItem(post.id, id), null);
  });

  test('待审核评论编辑后仍是待审核（不得自动公开）', async () => {
    await h.setSetting('comment_moderation', false);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 pending stays pending');
    const id = await seedComment(post, { content: 'A4 待审核原文', status: 'pending', aiModerated: true, aiVerdict: 'unsure' });

    const response = await editAs(id, 'A4 待审核新正文');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);
    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'pending', '待审核不得因编辑自动通过');
    assert.equal(raw.aiModerated, false, '新正文需要重新审核');
    assert.equal(await publicItem(post.id, id), null);
  });

  test('正文未变化：不重置审核状态与 AI 字段（只记录编辑时间）', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 unchanged content');
    const id = await seedComment(post, { content: 'A4 未变正文' });

    const response = await editAs(id, 'A4 未变正文');
    assert.equal(response.status, 200, `编辑失败: ${response.status} ${response.text}`);
    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'approved', '正文未变化不应触发复审');
    assert.equal(raw.aiModerated, true, '正文未变化不应清空 AI 判定');
    assert.equal(raw.aiVerdict, 'approve');
    assert.equal(raw.edited, true);
    assert.ok(await publicItem(post.id, id));
  });

  test('违禁词与垃圾模式编辑被拒绝，且原文与公开状态保留', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off', bannedWordsEnabled: true, bannedWords: ['违禁词示例'] });
    try {
      const post = await freshPost('A4 banned and spam');
      const id = await seedComment(post, { content: 'A4 合规原文' });

      const banned = await editAs(id, '这里包含违禁词示例');
      assert.equal(banned.status, 400, `违禁词编辑应被拒绝: ${banned.status} ${banned.text}`);
      assert.equal(errorCodeOf(banned.json), 'COMMENT_EDIT_BANNED');

      const spammy = await editAs(id, 'http://a.example http://b.example http://c.example');
      assert.equal(spammy.status, 400, `垃圾模式编辑应被拒绝: ${spammy.status} ${spammy.text}`);
      assert.equal(errorCodeOf(spammy.json), 'COMMENT_EDIT_SUSPICIOUS');

      const raw = await h.rawComment(id);
      assert.equal(raw.content, 'A4 合规原文', '被拒绝的编辑必须保留原文');
      assert.equal(raw.status, 'approved');
      assert.equal(raw.edited, false, '被拒绝的编辑不得写入编辑标记');
      const item = await publicItem(post.id, id);
      assert.ok(item, '被拒绝后评论保持公开');
      assert.equal(item.content, 'A4 合规原文');
    } finally {
      await h.setAi({ commentMode: 'off', bannedWordsEnabled: false, bannedWords: [] });
    }
  });

  test('空正文与超长正文编辑被拒绝并返回稳定错误码', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 empty and long');
    const id = await seedComment(post, { content: 'A4 长度校验原文' });

    const blank = await editAs(id, '   ');
    assert.equal(blank.status, 400);
    assert.equal(errorCodeOf(blank.json), 'COMMENT_EDIT_CONTENT_REQUIRED');

    const htmlOnly = await editAs(id, '<b></b>');
    assert.equal(htmlOnly.status, 400, '净化后为空也必须拒绝');
    assert.equal(errorCodeOf(htmlOnly.json), 'COMMENT_EDIT_CONTENT_REQUIRED');

    const long = await editAs(id, 'a'.repeat(2001));
    assert.equal(long.status, 400);
    assert.equal(errorCodeOf(long.json), 'COMMENT_EDIT_CONTENT_TOO_LONG');

    const raw = await h.rawComment(id);
    assert.equal(raw.content, 'A4 长度校验原文');
    assert.equal(raw.edited, false);
  });

  test('管理员批准后 public_comments 展示编辑后的新正文', async () => {
    await h.setSetting('comment_moderation', true);
    await h.setAi({ commentMode: 'off' });
    const post = await freshPost('A4 approve after edit');
    const id = await seedComment(post, { content: 'A4 批准前正文' });

    const edit = await editAs(id, 'A4 批准后正文');
    assert.equal(edit.status, 200, `编辑失败: ${edit.status} ${edit.text}`);
    assert.equal(await publicItem(post.id, id), null);

    const approve = await h.request('PATCH', `/api/collections/comments/records/${id}`, {
      body: { status: 'approved' },
      token: h.nativeToken,
    });
    assert.equal(approve.status, 200, `管理员批准失败: ${approve.status} ${approve.text}`);

    const raw = await h.rawComment(id);
    assert.equal(raw.status, 'approved');
    assert.equal(raw.content, 'A4 批准后正文');
    const item = await publicItem(post.id, id);
    assert.ok(item, '批准后评论必须重新公开');
    assert.equal(item.content, 'A4 批准后正文', '公开视图必须展示新正文');
  });
});
