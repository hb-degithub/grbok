import React, { useState } from 'react';
import { motion } from 'framer-motion';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { showToast } from '../ui/Toast';
import type { GuestbookMessage } from '../../hooks/domains/useGuestbook';
import { fadeUp } from '../../lib/motion';

const NICKNAME_MAX = 30;
const CONTENT_MAX = 500;

/**
 * 多行输入与 ui/Input 保持同一套令牌：
 * 表面色 + 冷灰控制线，聚焦切到唯一强调色并画 2px 焦点环。
 */
const textareaClass =
  'min-h-[104px] w-full min-w-0 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 py-2.5 text-[16px] leading-6 text-[var(--sf-ink)] placeholder:text-[var(--sf-ink-3)] transition-colors duration-200 ease-out outline-none focus-visible:border-[var(--sf-accent)] focus-visible:ring-2 focus-visible:ring-[var(--sf-accent)] sm:px-4 sm:text-sm';

interface GuestbookFormProps {
  /**
   * 容器提供的创建通道（与 GuestbookBoard 共用 useGuestbook 的 postMessage）。
   * 返回值是服务端创建记录：null = 创建失败，否则按其真实 status 展示反馈。
   */
  onSubmit: (data: { nickname: string; content: string }) => Promise<GuestbookMessage | null>;
}

/**
 * 留言表单：昵称 + 内容（带字数统计），前端预校验。
 * 表单不自行刷新列表，也不猜测审核状态：pending 显示「已提交，等待审核」，
 * show 显示「留言已发布」，失败时保留输入供用户重试。
 */
export default function GuestbookForm({ onSubmit }: GuestbookFormProps) {
  const [nickname, setNickname] = useState('');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const trimmedNickname = nickname.trim();
  const trimmedContent = content.trim();
  const canSubmit =
    !submitting &&
    trimmedNickname.length > 0 &&
    trimmedNickname.length <= NICKNAME_MAX &&
    trimmedContent.length > 0 &&
    trimmedContent.length <= CONTENT_MAX;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const created = await onSubmit({ nickname: trimmedNickname, content: trimmedContent });
      if (!created) {
        // 失败保留输入：用户可以直接修改或重试。
        showToast('提交失败，请确认已登录且未触发频控后重试', 'error');
        return;
      }
      showToast(created.status === 'show' ? '留言已发布' : '已提交，等待审核', 'success');
      setNickname('');
      setContent('');
    } catch {
      showToast('提交失败，可能是太频繁了，请稍后再试', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <motion.form variants={fadeUp} initial="hidden" animate="visible" onSubmit={handleSubmit} noValidate
      className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5 sm:p-6">
      <div className="border-b border-[var(--sf-line)] pb-3">
        <p className="font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">Guestbook / write</p>
        <h2 className="mt-1 text-lg font-semibold tracking-tight text-[var(--sf-ink)]">写下留言</h2>
        <p className="mt-1 text-xs text-[var(--sf-ink-3)]">匿名留言，昵称会公开展示</p>
      </div>
      <div className="mt-4 grid gap-4">
        <Input
          label="昵称"
          placeholder="你的昵称（30 字以内）"
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
          maxLength={NICKNAME_MAX + 10}
          helperText={`${trimmedNickname.length}/${NICKNAME_MAX}`}
          required
          autoComplete="name"
        />
        <div>
          <label htmlFor="guestbook-content" className="mb-1.5 block break-words text-sm font-medium leading-snug text-[var(--sf-ink-2)]">
            留言内容
          </label>
          <textarea
            id="guestbook-content"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="说点什么吧…（500 字以内）"
            rows={4}
            maxLength={CONTENT_MAX + 50}
            required
            className={textareaClass}
          />
          <div className="mt-1 flex justify-end font-mono text-caption text-[var(--sf-ink-3)]">
            {trimmedContent.length}/{CONTENT_MAX}
          </div>
        </div>
        <div>
          <Button type="submit" variant="primary" size="lg" loading={submitting} disabled={!canSubmit}>
            发布留言
          </Button>
        </div>
      </div>
    </motion.form>
  );
}
