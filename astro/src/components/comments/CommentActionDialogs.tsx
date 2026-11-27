import React from 'react';
import { motion } from 'framer-motion';
import { cn } from '../../lib/utils';
import AltchaField from '../auth/AltchaField';
import type { useAltchaGate } from '../../hooks/useAltchaGate';

type AltchaGateState = ReturnType<typeof useAltchaGate>;

interface CommentActionDialogsProps {
  inputClass: string;
  secondarySmallButtonClass: string;
  showReportForm: boolean;
  reportReason: string;
  setReportReason: (val: string) => void;
  isReporting: boolean;
  onReport: () => void;
  onCloseReport: () => void;
  reportSubmitted: boolean;
  reportError: string;
  isEditing: boolean;
  editContent: string;
  setEditContent: (val: string) => void;
  editEmail: string;
  setEditEmail: (val: string) => void;
  verificationCode: string;
  setVerificationCode: (val: string) => void;
  isSendingCode: boolean;
  codeSent: boolean;
  isSaving: boolean;
  editError: string;
  editCaptcha: AltchaGateState;
  onSendEditCode: () => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  showDeleteConfirm: boolean;
  deleteEmail: string;
  setDeleteEmail: (val: string) => void;
  deleteVerificationCode: string;
  setDeleteVerificationCode: (val: string) => void;
  isSendingDeleteCode: boolean;
  deleteCodeSent: boolean;
  isDeleting: boolean;
  deleteError: string;
  deleteCaptcha: AltchaGateState;
  onSendDeleteCode: () => void;
  onDelete: () => void;
  onCancelDelete: () => void;
}

export default function CommentActionDialogs({
  inputClass,
  secondarySmallButtonClass,
  showReportForm,
  reportReason,
  setReportReason,
  isReporting,
  onReport,
  onCloseReport,
  reportSubmitted,
  reportError,
  isEditing,
  editContent,
  setEditContent,
  editEmail,
  setEditEmail,
  verificationCode,
  setVerificationCode,
  isSendingCode,
  codeSent,
  isSaving,
  editError,
  editCaptcha,
  onSendEditCode,
  onEdit,
  onCancelEdit,
  showDeleteConfirm,
  deleteEmail,
  setDeleteEmail,
  deleteVerificationCode,
  setDeleteVerificationCode,
  isSendingDeleteCode,
  deleteCodeSent,
  isDeleting,
  deleteError,
  deleteCaptcha,
  onSendDeleteCode,
  onDelete,
  onCancelDelete,
}: CommentActionDialogsProps) {
  return (
    <>
      {/* 举报表单 */}
      {showReportForm && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          className="mt-3 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3"
        >
          <textarea
            value={reportReason}
            onChange={(e) => setReportReason(e.target.value)}
            placeholder="请说明举报原因..."
            rows={2}
            maxLength={500}
            className={inputClass}
          />
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              onClick={onReport}
              disabled={!reportReason.trim() || isReporting}
              className="focus-ring inline-flex min-h-9 items-center justify-center rounded-[2px] border border-[var(--sf-line-control)] px-3 py-1.5 font-mono text-caption uppercase tracking-[0.08em] text-[var(--sf-danger)] transition-colors hover:border-[var(--sf-line-strong)] disabled:opacity-50"
            >
              {isReporting ? '提交中...' : '提交举报'}
            </button>
            <button
              onClick={onCloseReport}
              className={secondarySmallButtonClass}
            >
              取消
            </button>
          </div>
        </motion.div>
      )}

      {/* 举报成功提示 */}
      {reportSubmitted && (
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          role="status"
          className="mt-2 text-xs text-emerald-600 dark:text-emerald-400"
        >
          举报已提交，感谢反馈
        </motion.p>
      )}

      {/* 举报失败提示：就近可读，不再只留在控制台 */}
      {reportError && (
        <p role="alert" className="mt-2 text-xs text-[var(--sf-danger)]">
          {reportError}
        </p>
      )}

      {/* 编辑表单 */}
      {isEditing && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          className="mt-3 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3"
        >
          <textarea
            value={editContent}
            onChange={(e) => setEditContent(e.target.value)}
            rows={3}
            maxLength={2000}
            className={inputClass}
          />
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap gap-2">
              <input
                type="email"
                value={editEmail}
                onChange={(e) => setEditEmail(e.target.value)}
                placeholder="你的邮箱"
                className={cn(inputClass, 'min-w-0 flex-1')}
              />
              <button
                onClick={onSendEditCode}
                disabled={!editEmail.trim() || isSendingCode || codeSent || editCaptcha.blocked}
                className={secondarySmallButtonClass}
              >
                {isSendingCode ? '发送中...' : codeSent ? '已发送' : '发送验证码'}
              </button>
            </div>
            <AltchaField
              ref={editCaptcha.ref}
              id="comment-edit-altcha"
              onVerified={editCaptcha.onVerified}
              onStatusChange={editCaptcha.onStatusChange}
            />
            <input
              type="text"
              value={verificationCode}
              onChange={(e) => setVerificationCode(e.target.value)}
              placeholder="6 位验证码"
              maxLength={6}
              className={inputClass}
            />
            {editError && <p role="alert" className="text-xs text-[var(--sf-danger)]">{editError}</p>}
            <div className="flex flex-wrap gap-2">
              <button
                onClick={onEdit}
                disabled={!editContent.trim() || !verificationCode.trim() || isSaving}
                className="focus-ring inline-flex min-h-9 items-center justify-center rounded-[2px] border border-[var(--sf-accent)] bg-[var(--sf-accent)] px-3 py-1.5 font-mono text-caption uppercase tracking-[0.08em] text-[var(--sf-on-accent)] transition-colors hover:bg-[var(--sf-accent-ink)] disabled:opacity-50"
              >
                {isSaving ? '保存中...' : '保存'}
              </button>
              <button
                onClick={onCancelEdit}
                className={secondarySmallButtonClass}
              >
                取消
              </button>
            </div>
          </div>
        </motion.div>
      )}

      {/* 删除确认 */}
      {showDeleteConfirm && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          className="mt-3 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3"
        >
          <p className="text-sm text-[var(--sf-danger)]">确定删除这条评论吗？此操作不可撤销。</p>
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap gap-2">
              <input
                type="email"
                value={deleteEmail}
                onChange={(e) => setDeleteEmail(e.target.value)}
                placeholder="你的邮箱"
                className={cn(inputClass, 'min-w-0 flex-1')}
              />
              <button
                onClick={onSendDeleteCode}
                disabled={!deleteEmail.trim() || isSendingDeleteCode || deleteCodeSent || deleteCaptcha.blocked}
                className={secondarySmallButtonClass}
              >
                {isSendingDeleteCode ? '发送中...' : deleteCodeSent ? '已发送' : '发送验证码'}
              </button>
            </div>
            <AltchaField
              ref={deleteCaptcha.ref}
              id="comment-delete-altcha"
              onVerified={deleteCaptcha.onVerified}
              onStatusChange={deleteCaptcha.onStatusChange}
            />
            <input
              type="text"
              value={deleteVerificationCode}
              onChange={(e) => setDeleteVerificationCode(e.target.value)}
              placeholder="6 位验证码"
              maxLength={6}
              className={inputClass}
            />
            {deleteError && <p role="alert" className="text-xs text-[var(--sf-danger)]">{deleteError}</p>}
            <div className="flex flex-wrap gap-2">
              <button
                onClick={onDelete}
                disabled={!deleteVerificationCode.trim() || isDeleting}
                className="focus-ring inline-flex min-h-9 items-center justify-center rounded-[2px] border border-[var(--sf-line-control)] px-3 py-1.5 font-mono text-caption uppercase tracking-[0.08em] text-[var(--sf-danger)] transition-colors hover:border-[var(--sf-line-strong)] disabled:opacity-50"
              >
                {isDeleting ? '删除中...' : '确认删除'}
              </button>
              <button
                onClick={onCancelDelete}
                className={secondarySmallButtonClass}
              >
                取消
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </>
  );
}
