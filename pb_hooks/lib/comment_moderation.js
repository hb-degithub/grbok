'use strict';

// 评论正文与审核策略的**唯一来源**（A4，2026-11-29 后端可靠性计划第 4 项）。
//
// 创建入口（pb_hooks/validate_comment.pb.js）与编辑入口
// （pb_hooks/lib/comment_actions_lib.js 的 editComment）必须共用这里的：
//   * 正文 HTML 不动点清洗（text_sanitize.stripHtmlToFixedPoint）；
//   * 长度上限、垃圾内容模式、违禁词匹配；
//   * 人工审核开关 + AI 审核档位 + Lv3 可信作者策略；
//   * 编辑后的审核状态推导（已批准→待审核；垃圾/待审核不变；未知 fail closed）；
//   * 既有 AI 子评论检测（编辑不得制造第二条回复）。
//
// JSVM 约束：本文件在请求级 runtime 内被 require，不在文件顶层访问 $app；
// ai_config 只在 readModerationPolicy 内按需加载，避免点赞/删除等请求也去
// 解析（并解密）AI 配置。

var sanitize = require('./text_sanitize.js');

// 正文/昵称长度上限：创建与编辑共用，不再各自硬编码。
var MAX_CONTENT_LENGTH = 2000;
var MAX_AUTHOR_NAME_LENGTH = 50;
// 既有可信作者策略：Lv3+ 用户的评论免审核（validate_comment 创建路径的历史行为）。
var TRUSTED_LEVEL = 3;

var COMMENTS_ENABLED_KEY = 'enable_comments';
var MODERATION_SETTING_KEY = 'comment_moderation';

/** 正文 HTML 不动点清洗（防 <<b>script> / <scr<script>ipt> 绕过）。 */
function sanitizeContent(value) {
  return sanitize.stripHtmlToFixedPoint(value);
}

/** 垃圾内容模式：链接过多、超长重复字符、控制字符。 */
function hasSpamPattern(content) {
  var text = String(content || '');
  var linkCount = (text.match(/https?:\/\//gi) || []).length;
  if (linkCount > 2) return true;
  if (/(.)\1{24,}/.test(text)) return true;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return true;
  return false;
}

/** 返回命中的第一个违禁词（大小写不敏感）；未命中返回 ''。 */
function firstBannedWord(content, bannedWords) {
  var text = String(content || '').toLowerCase();
  var words = bannedWords || [];
  for (var i = 0; i < words.length; i++) {
    var word = String(words[i] || '').toLowerCase();
    if (word && text.indexOf(word) !== -1) return word;
  }
  return '';
}

/**
 * 读取 settings 中的布尔开关。
 * PB 0.22 JSVM：json 字段 record.get() 返回字节数组（true 变成 [116,114,117,101]），
 * 必须 getString 取 JSON 文本再解析；兼容 json 布尔 true（'true'）与字符串（'"true"'）。
 */
function readBooleanSetting(dao, key, fallback) {
  try {
    var record = dao.findFirstRecordByFilter('settings', 'key = {:key}', { key: key });
    var value = JSON.parse(record.getString('value'));
    return value === true || value === 'true';
  } catch (_) {
    return fallback;
  }
}

/** 一次性读取编辑/创建都要用的审核策略（settings + ai_settings）。 */
function readModerationPolicy(dao) {
  var target = dao || ($app && typeof $app.dao === 'function' ? $app.dao() : null);
  var aiPolicy = require('./ai_config.js').commentPolicy(target);
  return {
    commentsEnabled: readBooleanSetting(target, COMMENTS_ENABLED_KEY, true),
    moderationEnabled: readBooleanSetting(target, MODERATION_SETTING_KEY, true),
    aiMode: aiPolicy.commentMode,
    bannedWordsEnabled: aiPolicy.bannedWordsEnabled,
    bannedWords: aiPolicy.bannedWords,
  };
}

/**
 * 是否需要人工/AI 复审。
 * 与创建路径完全同口径：Lv3+ 免审核；否则人工审核开启或 AI 审核档位非 off 即需复审。
 */
function requiresReview(opts) {
  var options = opts || {};
  var level = Number(options.authorLevel) || 0;
  if (level >= TRUSTED_LEVEL) return false;
  if (options.moderationEnabled === true) return true;
  return String(options.aiMode || 'off') !== 'off';
}

/**
 * 正文确实变化后的审核状态：
 *   spam      保持垃圾（人工/系统标记不得因作者编辑而自动公开）；
 *   pending   保持待审核（不得因编辑自动通过）；
 *   approved  需复审 → pending，可信策略保留 → approved；
 *   其它/空   fail closed 为 pending。
 */
function statusAfterContentChange(currentStatus, needsReview) {
  var status = String(currentStatus || '');
  if (status === 'spam') return 'spam';
  if (status === 'pending') return 'pending';
  if (status === 'approved') return needsReview ? 'pending' : 'approved';
  return 'pending';
}

/**
 * 解析评论作者的可信等级（0 = 不可信）。
 * 仅当评论归属的账号邮箱与评论 author_email 一致且已验证时，才采用账号等级；
 * 否则（冒名剥离、账号不存在、邮箱被改写）一律按不可信处理。
 */
function resolveTrustedLevel(dao, record) {
  if (!record) return 0;
  var userId = String(record.getString('author_user') || '');
  var email = String(record.getString('author_email') || '').trim().toLowerCase();
  var user = null;
  if (userId) {
    try {
      user = dao.findRecordById('users', userId);
    } catch (_) {
      user = null;
    }
  }
  if (!user && email) {
    try {
      user = dao.findFirstRecordByFilter('users', 'email = {:email}', { email: email });
    } catch (_) {
      user = null;
    }
  }
  if (!user) return 0;
  var userEmail = String(user.getString('email') || '').trim().toLowerCase();
  if (!email || userEmail !== email) return 0;
  var verified = false;
  try {
    verified = user.getBool('verified') === true;
  } catch (_) {
    verified = false;
  }
  if (!verified) return 0;
  return user.getInt('level') || 1;
}

/** 该评论下是否已有 AI 子评论（防一次编辑产生第二条回复）。 */
function hasAiReplyChild(dao, commentId) {
  if (!commentId) return false;
  try {
    return !!dao.findFirstRecordByFilter('comments', 'parent_id = {:id} && is_ai = true', { id: commentId });
  } catch (_) {
    // 无匹配记录时 PB 抛错，等价于「没有 AI 子评论」。
    return false;
  }
}

module.exports = {
  MAX_CONTENT_LENGTH: MAX_CONTENT_LENGTH,
  MAX_AUTHOR_NAME_LENGTH: MAX_AUTHOR_NAME_LENGTH,
  TRUSTED_LEVEL: TRUSTED_LEVEL,
  sanitizeContent: sanitizeContent,
  hasSpamPattern: hasSpamPattern,
  firstBannedWord: firstBannedWord,
  readBooleanSetting: readBooleanSetting,
  readModerationPolicy: readModerationPolicy,
  requiresReview: requiresReview,
  statusAfterContentChange: statusAfterContentChange,
  resolveTrustedLevel: resolveTrustedLevel,
  hasAiReplyChild: hasAiReplyChild,
};
