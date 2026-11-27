import React from 'react';
import { motion } from 'framer-motion';
import { cn } from '../../../lib/utils';
import type { Post } from '../../../lib/services/adminPostService';
import {
  BTN_BASE,
  BTN_QUIET,
  BTN_SM,
  CHIP_BASE,
  formatDate,
  itemVariants,
  listVariants,
  statusColors,
  statusLabels,
} from './postStyles';

interface PostListSectionProps {
  posts: Post[];
  loading: boolean;
  error: string | null;
  page: number;
  totalPages: number;
  assisting: string | null;
  onSetPage: (page: number) => void;
  onRetry: () => void;
  onAiOptimize: (post: Post) => void;
  onEdit: (post: Post) => void;
  onDelete: (id: string) => void;
}

export default function PostListSection({
  posts,
  loading,
  error,
  page,
  totalPages,
  assisting,
  onSetPage,
  onRetry,
  onAiOptimize,
  onEdit,
  onDelete,
}: PostListSectionProps) {
  return (
    <>
      {/* 列表错误：显式展示 + 可重试，绝不把请求失败伪装成「暂无文章」 */}
      {error && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-[3px] border border-[var(--sf-danger)] bg-[var(--sf-surface)] px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="break-words text-label leading-relaxed text-[var(--sf-danger)] [overflow-wrap:anywhere]">
            文章列表加载失败：{error}
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {/* 翻页失败的安全出口：旧页数据已清空时，一键回到第 1 页重新取数 */}
            {page > 1 && (
              <button
                type="button"
                onClick={() => onSetPage(1)}
                disabled={loading}
                className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}
              >
                返回第 1 页
              </button>
            )}
            <button
              type="button"
              onClick={onRetry}
              disabled={loading}
              className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}
            >
              重试
            </button>
          </div>
        </div>
      )}

      {/* 文章列表 */}
      {loading ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-20 animate-pulse rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)]" />
          ))}
        </div>
      ) : posts.length === 0 ? (
        error ? null : (
          <div className="flex flex-col items-center gap-1.5 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 py-10 text-center">
            <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">EMPTY / 0</p>
            <p className="text-label text-[var(--sf-ink-2)]">暂无文章</p>
          </div>
        )
      ) : (
        <div className="min-w-0 overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-line)] bg-[var(--sf-canvas)] px-3 py-2 font-mono text-caption uppercase tracking-[0.16em] text-[var(--sf-ink-3)]">
            <span>Post / 文章</span>
            <span className="tabular-nums">共 {posts.length} 条</span>
          </div>
          <motion.div
            variants={listVariants}
            initial="hidden"
            animate="visible"
          >
            {posts.map((post) => (
              <motion.div
                key={post.id}
                variants={itemVariants}
                className="min-w-0 border-b border-[var(--sf-line-soft)] px-3 py-3 transition-colors last:border-b-0 hover:bg-[var(--sf-canvas)]"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={CHIP_BASE + ' ' + (statusColors[post.status] || 'border-[var(--sf-line)] text-[var(--sf-ink-3)]')}>
                        {statusLabels[post.status]}
                      </span>
                      {post.is_pinned && (
                        <span className={CHIP_BASE + ' border-[var(--sf-accent)] text-[var(--sf-accent-ink)]'}>
                          置顶
                        </span>
                      )}
                      {post.is_featured && (
                        <span className={CHIP_BASE + ' border-amber-600/45 text-amber-700 dark:border-amber-400/45 dark:text-amber-300'}>
                          精选
                        </span>
                      )}
                      {post.is_ai && (
                        <span
                          className={CHIP_BASE + ' border-[var(--sf-accent)] text-[var(--sf-accent-ink)]'}
                          title="本文由 AI 一键成文创建"
                        >
                          AI 生成
                        </span>
                      )}
                    </div>
                    <h3 className="mt-1.5 break-words text-label font-semibold leading-snug text-[var(--sf-ink)] [overflow-wrap:anywhere]">{post.title}</h3>
                    <p className="mt-1 line-clamp-2 break-words text-label leading-relaxed text-[var(--sf-ink-2)] [overflow-wrap:anywhere]">{post.excerpt}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-caption tracking-[0.06em] text-[var(--sf-ink-3)]">
                      <span className="tabular-nums">{formatDate(post.published_at || post.updated)}</span>
                      <span className="tabular-nums">{post.views || 0} 浏览</span>
                      <span className="break-all">/{post.slug}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      onClick={() => onAiOptimize(post)}
                      disabled={assisting !== null}
                      className="inline-flex h-10 w-10 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] disabled:cursor-not-allowed disabled:opacity-50"
                      title="AI 优化（生成标题/摘要/标签建议）"
                      aria-label="AI 优化"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
                      </svg>
                    </button>
                    <button
                      onClick={() => onEdit(post)}
                      className="inline-flex h-10 w-10 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
                      title="编辑"
                      aria-label="编辑"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                      </svg>
                    </button>
                    <button
                      onClick={() => onDelete(post.id)}
                      className="inline-flex h-10 w-10 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-danger)] hover:text-[var(--sf-danger)]"
                      title="删除"
                      aria-label="删除"
                    >
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                </div>
              </motion.div>
            ))}
          </motion.div>
        </div>
      )}

      {/* 分页 */}
      {totalPages > 1 && (
        <nav className="flex flex-wrap items-center gap-2" aria-label="文章分页">
          <span className="mr-auto font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-ink-3)]">
            PAGE / {page} / {totalPages}
          </span>
          <button
            onClick={() => onSetPage(page - 1)}
            disabled={page <= 1}
            className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}
          >
            上一页
          </button>
          <button
            onClick={() => onSetPage(page + 1)}
            disabled={page >= totalPages}
            className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}
          >
            下一页
          </button>
        </nav>
      )}
    </>
  );
}
