(function () {
  onRecordAfterCreateRequest(function (e) {
    var record = e.record;
    try {
      var post = $app.dao().findRecordById('posts', record.getString('post_id'));
      var authorId = post.getString('author');
      var commenter = String(record.getString('author_name') || '').trim();
      var commenterEmail = String(record.getString('author_email') || '').trim().toLowerCase();
      var base = String($os.getenv('PUBLIC_SITE_URL') || $app.settings().meta.appUrl || 'https://hlydwz.com').replace(/\/$/, '');
      var postUrl = base + '/posts/' + encodeURIComponent(post.getString('slug') || post.id);
      
      // 1. 通知文章作者（如果开启通知）
      if (authorId) {
        var author = $app.dao().findRecordById('users', authorId);
        var recipient = String(author.getString('email') || '').trim().toLowerCase();
        var notifyPostComment = author.getBool('notify_post_comment');
        
        // 检查是否开启通知，且不是作者自己评论
        if (recipient && notifyPostComment !== false && commenterEmail !== recipient) {
          $app.dao().runInTransaction(function (txDao) {
            require(__hooks + '/lib/mail_outbox.js').enqueue(txDao, {
              dedupeKey: 'comment:' + record.id + ':author:' + authorId,
              category: 'comment_notification', recipient: recipient, templateKey: 'comment_new',
              variables: { postTitle: post.getString('title'), commenter: commenter || '读者', content: record.getString('content'), postUrl: postUrl },
            });
          });
        }
      }
      
      // 2. 通知被回复的评论作者（如果是回复评论）
      var parentId = String(record.getString('parent_id') || '').trim();
      if (parentId) {
        // 父记录读取与入队分开 try：父评论被硬删除是预期竞态，入队异常是投递故障，
        // 两者都不影响评论创建，但必须能区分（不能把入队失败当作“父缺失”静默吞掉）。
        var parentComment = null;
        try {
          parentComment = $app.dao().findRecordById('comments', parentId);
        } catch (parentLookupError) {
          console.log('[comment-mail] operation=reply result=parent_missing');
        }
        if (parentComment) {
          var parentAuthorUserId = parentComment.getString('author_user');
          var parentAuthorEmail = String(parentComment.getString('author_email') || '').trim().toLowerCase();

          // 只通知注册用户（有 author_user 关联）
          if (parentAuthorUserId) {
            var parentAuthor = $app.dao().findRecordById('users', parentAuthorUserId);
            var parentRecipient = String(parentAuthor.getString('email') || '').trim().toLowerCase();
            var notifyCommentReply = parentAuthor.getBool('notify_comment_reply');

            // 检查是否开启通知，且不是回复自己的评论
            if (parentRecipient && notifyCommentReply !== false && commenterEmail !== parentRecipient) {
              var mailOutbox = require(__hooks + '/lib/mail_outbox.js');
              var enqueueOutcome = null;
              try {
                $app.dao().runInTransaction(function (txDao) {
                  enqueueOutcome = mailOutbox.enqueue(txDao, {
                    dedupeKey: 'comment_reply:' + record.id + ':parent:' + parentId,
                    category: 'comment_reply_notification', recipient: parentRecipient, templateKey: 'comment_reply',
                    variables: {
                      postTitle: post.getString('title'),
                      commenter: commenter || '读者',
                      content: record.getString('content'),
                      postUrl: postUrl,
                      parentCommenter: parentComment.getString('author_name') || '读者',
                      // 父评论引用在入队前按队列字段 500 上限做 Unicode 安全裁剪；
                      // 子评论正文仍走 content 的 2000 上限。
                      parentContent: mailOutbox.clipText(parentComment.getString('content'), mailOutbox.PARENT_REFERENCE_MAX)
                    },
                  });
                });
              } catch (enqueueError) {
                console.log('[comment-mail] operation=reply result=enqueue_error');
              }
              if (enqueueOutcome) {
                console.log('[comment-mail] operation=reply result=' + (enqueueOutcome.queued ? 'queued' : String(enqueueOutcome.status || 'not_queued')));
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[comment-mail] operation=enqueue result=INTERNAL_ERROR detail=' + String(err && err.message || err).slice(0, 200));
    }
    if (typeof e.next === 'function') e.next();
  }, 'comments');

  // AI 回复草稿由 worker 经 DAO 创建（不触发 create 钩子），管理员在后台点"通过"后
  // 经 SDK update（status pending → approved）——这里补发被回复者通知。
  // 处理器对任何 comments update 都触发，因此先看 is_ai 提前返回，避免无谓开销。
  // 注意：handler 在请求级 runtime 重新 eval，不能引用 IIFE 闭包，必须自包含。
  onRecordAfterUpdateRequest(function (e) {
    try {
      var record = e.record;
      // 非 AI 回复或未通过：直接跳过（本处理器对任何 comments update 都会触发）
      if (record && record.get('is_ai') === true && record.getString('status') === 'approved') {
        var parentId = String(record.getString('parent_id') || '').trim();
        if (parentId) {
          // 复用 create 处理器"收件人2（被回复评论作者）"的查找/偏好检查/变量组装逻辑
          var post = $app.dao().findRecordById('posts', record.getString('post_id'));
          var commenter = String(record.getString('author_name') || '').trim();
          var commenterEmail = String(record.getString('author_email') || '').trim().toLowerCase();
          var base = String($os.getenv('PUBLIC_SITE_URL') || $app.settings().meta.appUrl || 'https://hlydwz.com').replace(/\/$/, '');
          var postUrl = base + '/posts/' + encodeURIComponent(post.getString('slug') || post.id);

          var parentComment = null;
          try {
            parentComment = $app.dao().findRecordById('comments', parentId);
          } catch (parentLookupError) {
            console.log('[comment-mail] operation=reply result=parent_missing');
          }

          // 只通知注册用户（有 author_user 关联）
          if (parentComment && parentComment.getString('author_user')) {
            var parentAuthorUserId = parentComment.getString('author_user');
            var parentAuthor = $app.dao().findRecordById('users', parentAuthorUserId);
            var parentRecipient = String(parentAuthor.getString('email') || '').trim().toLowerCase();
            var notifyCommentReply = parentAuthor.getBool('notify_comment_reply');

            // 检查是否开启通知，且不是回复自己的评论
            if (parentRecipient && notifyCommentReply !== false && commenterEmail !== parentRecipient) {
              var mailOutbox = require(__hooks + '/lib/mail_outbox.js');
              var enqueueOutcome = null;
              try {
                $app.dao().runInTransaction(function (txDao) {
                  enqueueOutcome = mailOutbox.enqueue(txDao, {
                    dedupeKey: 'comment_reply:' + record.id + ':parent:' + parentId,
                    category: 'comment_reply_notification', recipient: parentRecipient, templateKey: 'comment_reply',
                    variables: {
                      postTitle: post.getString('title'),
                      commenter: commenter || '读者',
                      content: record.getString('content'),
                      postUrl: postUrl,
                      parentCommenter: parentComment.getString('author_name') || '读者',
                      // 与人工回复路径同一长度契约：入队前裁剪父评论引用。
                      parentContent: mailOutbox.clipText(parentComment.getString('content'), mailOutbox.PARENT_REFERENCE_MAX)
                    },
                  });
                });
              } catch (enqueueError) {
                console.log('[comment-mail] operation=reply result=enqueue_error');
              }
              if (enqueueOutcome) {
                console.log('[comment-mail] operation=reply result=' + (enqueueOutcome.queued ? 'queued' : String(enqueueOutcome.status || 'not_queued')));
              }
            }
          }
        }
      }
    } catch (err) {
      // 通知失败不影响审核操作
      console.error('[comment-mail] operation=enqueue-ai-reply result=INTERNAL_ERROR detail=' + String(err && err.message || err).slice(0, 200));
    }
    if (typeof e.next === 'function') e.next();
  }, 'comments');
})();
