import React from 'react';
import { cn } from '../../../lib/utils';
import type { AssistMetaResult } from '../../../lib/services/aiAssistService';
import { BTN_BASE, BTN_QUIET, CHIP_BASE } from './postStyles';

interface PostAiSuggestionsPanelProps {
  metaResult: AssistMetaResult;
  onDismiss: () => void;
  onApplyTitle: (title: string) => void;
  onApplyExcerpt: () => void;
  onApplyTags: () => void;
  onApplySeoDescription: () => void;
}

export default function PostAiSuggestionsPanel({
  metaResult,
  onDismiss,
  onApplyTitle,
  onApplyExcerpt,
  onApplyTags,
  onApplySeoDescription,
}: PostAiSuggestionsPanelProps) {
  return (
    <div className="mb-4 space-y-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-caption uppercase tracking-[0.18em] text-[var(--sf-accent-ink)]">AI 建议</span>
        <button
          onClick={onDismiss}
          className="min-h-8 rounded-[3px] border border-[var(--sf-line)] px-2 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
        >
          收起
        </button>
      </div>

      {metaResult.titles.length > 0 && (
        <div>
          <div className="mb-1.5 font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">候选标题（点击回填）</div>
          <div className="flex flex-wrap gap-1.5">
            {metaResult.titles.map((title, i) => (
              <button
                key={`${i}-${title}`}
                onClick={() => onApplyTitle(title)}
                className="max-w-full break-words rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-2.5 py-1.5 text-left text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] [overflow-wrap:anywhere]"
              >
                {title}
              </button>
            ))}
          </div>
        </div>
      )}

      {metaResult.excerpt && (
        <div>
          <div className="mb-1.5 font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">摘要</div>
          <p className="break-words text-caption leading-relaxed text-[var(--sf-ink)] [overflow-wrap:anywhere]">{metaResult.excerpt}</p>
          <button
            onClick={onApplyExcerpt}
            className={cn(BTN_BASE, BTN_QUIET, 'mt-2 min-h-8 px-2.5 text-caption')}
          >
            回填摘要
          </button>
        </div>
      )}

      {metaResult.tag_names.length > 0 && (
        <div>
          <div className="mb-1.5 font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">建议标签</div>
          <div className="flex flex-wrap gap-1.5">
            {metaResult.tag_names.map((name, i) => (
              <span
                key={`${i}-${name}`}
                className={CHIP_BASE + ' border-[var(--sf-line)] text-[var(--sf-ink-3)]'}
              >
                {name}
              </span>
            ))}
          </div>
          <button
            onClick={onApplyTags}
            className={cn(BTN_BASE, BTN_QUIET, 'mt-2 min-h-8 px-2.5 text-caption')}
          >
            并入已选标签
          </button>
        </div>
      )}

      {metaResult.seo_description && (
        <div>
          <div className="mb-1.5 font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]">SEO 描述</div>
          <p className="break-words text-caption leading-relaxed text-[var(--sf-ink)] [overflow-wrap:anywhere]">{metaResult.seo_description}</p>
          <button
            onClick={onApplySeoDescription}
            className={cn(BTN_BASE, BTN_QUIET, 'mt-2 min-h-8 px-2.5 text-caption')}
          >
            回填 SEO 描述
          </button>
        </div>
      )}
    </div>
  );
}
