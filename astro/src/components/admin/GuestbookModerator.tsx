import React, { useState } from 'react';
import { motion } from 'framer-motion';
import { useGuestbookAdmin } from '../../hooks/domains/useGuestbookAdmin';
import { GUESTBOOK_VERDICT_LABELS, type GuestbookItem } from '../../lib/services/guestbookService';
import ConfirmDialog from '../ui/ConfirmDialog';

/* ===========================
   留言治理（后台）
   - 只用 --sf-* 令牌：surface/canvas + 四档细线 + 三档墨色 + 单一强调色；
   - 圆角统一 3px（徽标 2px），列表靠 1px 细线分隔，行 hover 只改底色；
   - 状态色只用于语义：显示中 emerald、已隐藏 ink-3、删除 --sf-danger；
   - AI 审核结论徽章：通过 emerald、垃圾 --sf-danger、存疑 amber、失败 ink-3。
   列表、筛选、上下架与删除确认（ConfirmDialog）逻辑与改造前一致。
   =========================== */

type Tone = 'neutral' | 'success';

const TONE_CHIP: Record<Tone, string> = {
  neutral: 'border-[var(--sf-line)] text-[var(--sf-ink-3)]',
  success: 'border-emerald-600/45 text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300',
};

/** AI 审核结论徽章配色（与评论审核页同一套语义色） */
const VERDICT_CHIP: Record<string, string> = {
  approve: 'border-emerald-600/45 text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300',
  spam: 'border-[var(--sf-danger)] text-[var(--sf-danger)]',
  unsure: 'border-amber-600/45 text-amber-700 dark:border-amber-400/45 dark:text-amber-300',
  error: 'border-[var(--sf-line)] text-[var(--sf-ink-3)]',
};

const BTN_BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-[3px] border font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';
const BTN_SECONDARY =
  'border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink)] hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)]';
const BTN_ACCENT =
  'border-[var(--sf-accent)] bg-[var(--sf-surface)] text-[var(--sf-accent-ink)] hover:bg-[var(--sf-accent)] hover:text-[var(--sf-on-accent)]';
const BTN_DANGER =
  'border-[var(--sf-danger)] bg-[var(--sf-surface)] text-[var(--sf-danger)] hover:bg-[var(--sf-danger)] hover:text-[var(--sf-on-accent)]';
const BTN_SM = 'min-h-8 px-2.5 text-caption';

const FILTER_ON = 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)]';
const FILTER_OFF =
  'border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]';

const TABLE_HEAD =
  'border-b border-[var(--sf-line)] bg-[var(--sf-canvas)] text-left font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]';
const TABLE_ROW = 'border-b border-[var(--sf-line-soft)] transition-colors last:border-b-0 hover:bg-[var(--sf-canvas)]';
const TH = 'whitespace-nowrap px-3 py-2 font-medium';
const TD = 'px-3 py-2.5 align-top';

function cx(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(' ');
}

function verdictLabel(verdict?: string) {
  if (!verdict) return '';
  return GUESTBOOK_VERDICT_LABELS[verdict] || verdict;
}

export default function GuestbookModerator() {
  const {
    items,
    loading,
    error,
    status,
    filter,
    setFilter,
    toggleStatus: toggleStatusService,
    remove: removeService,
    moderatingId,
    moderatingAll,
    moderationSummary,
    moderate,
    moderateAll,
  } = useGuestbookAdmin();

  const toggleStatus = async (item: GuestbookItem) => {
    await toggleStatusService(item);
  };

  const [pendingDelete, setPendingDelete] = useState<GuestbookItem | null>(null);

  const remove = (item: GuestbookItem) => {
    setPendingDelete(item);
  };

  const confirmRemove = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    await removeService(target);
  };

  const aiBusy = moderatingAll || moderatingId !== '';

  const fmtDate = (s: string) => {
    if (!s) return '-';
    try { return new Date(s.replace(' ', 'T')).toLocaleString('zh-CN'); } catch { return s; }
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="min-w-0 space-y-4">
      <header className="min-w-0">
        <p className="flex items-center gap-2 font-mono text-caption uppercase tracking-[0.22em] text-[var(--sf-ink-3)]">
          <span className="h-1 w-1 bg-[var(--sf-accent)]" aria-hidden="true" />
          Guestbook / Moderate
        </p>
        <h1 className="mt-1.5 break-words text-xl font-bold leading-tight tracking-tight text-[var(--sf-ink)]">留言治理</h1>
        <p className="mt-1.5 text-label text-[var(--sf-ink-2)]">管理公开留言板的显示与删除；可用 AI 先筛出垃圾与存疑留言</p>
      </header>

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="留言状态筛选">
          {['', 'show', 'hidden'].map((s) => (
            <button
              key={s || 'all'}
              type="button"
              onClick={() => setFilter(s)}
              aria-pressed={filter === s}
              className={cx(
                'min-h-8 rounded-[3px] border px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]',
                filter === s ? FILTER_ON : FILTER_OFF
              )}
            >
              {s === 'show' ? '显示中' : s === 'hidden' ? '已隐藏' : '全部'}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void moderateAll()}
          disabled={aiBusy || items.length === 0}
          className={cx(BTN_BASE, BTN_ACCENT, BTN_SM, 'ml-auto')}
          title="对当前列表中的每条留言串行执行 AI 审核；单条失败不中断"
        >
          {moderatingAll
            ? `AI 审核中 ${moderationSummary?.done ?? 0}/${moderationSummary?.total ?? items.length}`
            : 'AI 审核全部'}
        </button>
      </div>

      {moderatingAll && moderationSummary && (
        <p role="status" data-state="running" className="font-mono text-caption tracking-[0.04em] text-[var(--sf-ink-2)]">
          AI 审核进度 {moderationSummary.done}/{moderationSummary.total} · 通过 {moderationSummary.approved} / 隐藏{' '}
          {moderationSummary.hidden} / 存疑 {moderationSummary.unsure} / 失败 {moderationSummary.failed}
        </p>
      )}

      {error && (
        <div role="alert" className="break-words rounded-[3px] border border-[var(--sf-danger)] bg-[var(--sf-surface)] px-3 py-2 text-label text-[var(--sf-danger)] [overflow-wrap:anywhere]">
          {error}
        </div>
      )}
      {status && (
        <div role="status" className="break-words rounded-[3px] border border-emerald-600/45 bg-[var(--sf-surface)] px-3 py-2 text-label text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300 [overflow-wrap:anywhere]">
          {status}
        </div>
      )}
      {loading && (
        <p className="flex items-center gap-2 font-mono text-caption tracking-[0.18em] text-[var(--sf-ink-3)]">
          <span className="h-1 w-1 animate-pulse bg-[var(--sf-accent)]" aria-hidden="true" />
          加载中…
        </p>
      )}

      {!loading && items.length === 0 && (
        <div className="flex flex-col items-center gap-1.5 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 py-10 text-center">
          <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">EMPTY / 0</p>
          <p className="text-label text-[var(--sf-ink-2)]">暂无留言记录</p>
        </div>
      )}

      {!loading && items.length > 0 && (
        <div className="min-w-0 overflow-x-auto rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]">
          <table className="w-full min-w-[52rem] border-collapse text-label">
            <caption className="sr-only">留言列表</caption>
            <thead>
              <tr className={TABLE_HEAD}>
                <th scope="col" className={TH}>昵称</th>
                <th scope="col" className={TH}>内容</th>
                <th scope="col" className={TH}>状态 / AI 结论</th>
                <th scope="col" className={TH}>时间</th>
                <th scope="col" className={cx(TH, 'text-right')}>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className={TABLE_ROW}>
                  <td className={cx(TD, 'whitespace-nowrap font-medium text-[var(--sf-ink)]')}>{item.nickname}</td>
                  <td className={cx(TD, 'min-w-[16rem] max-w-[32rem] whitespace-normal')}>
                    <p className="break-words leading-relaxed text-[var(--sf-ink-2)] [overflow-wrap:anywhere]">{item.content}</p>
                  </td>
                  <td className={TD}>
                    <div className="flex flex-col items-start gap-1">
                      <span
                        className={cx(
                          'inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-caption leading-none tracking-[0.08em]',
                          item.status === 'show' ? TONE_CHIP.success : TONE_CHIP.neutral
                        )}
                      >
                        {item.status === 'show' ? '显示' : '隐藏'}
                      </span>
                      {item.ai_verdict && (
                        <span
                          className={cx(
                            'inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-caption leading-none tracking-[0.08em]',
                            VERDICT_CHIP[item.ai_verdict] || TONE_CHIP.neutral
                          )}
                          title={item.ai_reason || undefined}
                        >
                          AI {verdictLabel(item.ai_verdict)}
                        </span>
                      )}
                      {item.ai_reason && (
                        <span className="max-w-[12rem] truncate font-mono text-caption text-[var(--sf-ink-3)]" title={item.ai_reason}>
                          {item.ai_reason}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={cx(TD, 'whitespace-nowrap font-mono text-caption text-[var(--sf-ink-3)]')}>{fmtDate(item.created)}</td>
                  <td className={cx(TD, 'text-right')}>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => void moderate(item)}
                        disabled={aiBusy}
                        className={cx(BTN_BASE, BTN_ACCENT, BTN_SM)}
                        title={item.ai_verdict ? '重新执行 AI 审核' : '立即执行 AI 审核'}
                        aria-label={item.ai_verdict ? `重新 AI 审核「${item.nickname}」的留言` : `AI 审核「${item.nickname}」的留言`}
                      >
                        {moderatingId === item.id ? '审核中' : item.ai_verdict ? 'AI 重审' : 'AI 审核'}
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleStatus(item)}
                        className={cx(BTN_BASE, BTN_SECONDARY, BTN_SM)}
                        title={item.status === 'show' ? '隐藏留言' : '显示留言'}
                        aria-label={item.status === 'show' ? '隐藏留言' : '显示留言'}
                      >
                        {item.status === 'show' ? '隐藏' : '显示'}
                      </button>
                      <button
                        type="button"
                        onClick={() => remove(item)}
                        className={cx(BTN_BASE, BTN_DANGER, BTN_SM)}
                        title="删除留言"
                        aria-label="删除留言"
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除留言"
        message={pendingDelete ? `确定删除「${pendingDelete.nickname}」的留言？此操作不可逆。` : ''}
        confirmLabel="删除"
        danger
        onConfirm={confirmRemove}
        onCancel={() => setPendingDelete(null)}
      />
    </motion.div>
  );
}
