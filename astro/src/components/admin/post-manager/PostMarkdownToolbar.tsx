import React from 'react';
import PostFormatButton from './PostFormatButton';
import { FORMAT_BTN_CLS } from './postStyles';
import {
  CODE_LANGUAGES,
  HEADING_LEVELS,
  type MarkdownAction,
} from './postMarkdownHelpers';

interface PostMarkdownToolbarProps {
  codeLanguage: string;
  onCodeLanguageChange: (language: string) => void;
  headingLevel: number;
  onHeadingLevelChange: (level: number) => void;
  onAction: (action: MarkdownAction) => void;
  onOpenImagePicker: () => void;
}

/** Markdown 格式化工具条：按钮统一用 aria-label 暴露动作名 */
export default function PostMarkdownToolbar({
  codeLanguage,
  onCodeLanguageChange,
  headingLevel,
  onHeadingLevelChange,
  onAction,
  onOpenImagePicker,
}: PostMarkdownToolbarProps) {
  return (
    <div role="toolbar" aria-label="Markdown 格式工具" className="mb-2 flex flex-wrap items-center gap-1">
      <PostFormatButton
        action="bold"
        label="加粗"
        shortcut="Ctrl/Cmd+B"
        visible={<strong>B</strong>}
        onAction={onAction}
      />
      <PostFormatButton
        action="italic"
        label="斜体"
        shortcut="Ctrl/Cmd+I"
        visible={<em>I</em>}
        onAction={onAction}
      />
      <PostFormatButton
        action="inlineCode"
        label="行内代码"
        shortcut="Ctrl/Cmd+E"
        visible="code"
        onAction={onAction}
      />
      <PostFormatButton
        action="codeBlock"
        label="代码块"
        shortcut="Shift+Enter"
        visible="```"
        onAction={onAction}
      />
      <select
        aria-label="代码块语言"
        title="代码块语言"
        value={codeLanguage}
        onChange={(event) => onCodeLanguageChange(event.target.value)}
        className="h-8 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-1 font-mono text-caption text-[var(--sf-ink-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
      >
        {CODE_LANGUAGES.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      <PostFormatButton
        action="link"
        label="链接"
        shortcut="Ctrl/Cmd+K"
        visible="link"
        onAction={onAction}
      />
      <button
        type="button"
        aria-label="图片"
        title="图片（复用媒体库）"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onOpenImagePicker}
        className={FORMAT_BTN_CLS}
      >
        img
      </button>
      <PostFormatButton action="table" label="表格" visible="table" onAction={onAction} />
      <PostFormatButton action="quote" label="引用" visible="quote" onAction={onAction} />
      <PostFormatButton action="unorderedList" label="无序列表" visible="ul" onAction={onAction} />
      <PostFormatButton action="orderedList" label="有序列表" visible="ol" onAction={onAction} />
      {/* aria-label 用「插入标题」而不是「标题」：后者会与文章标题输入框的
          label 撞名，令 getByLabelText('标题') 出现歧义（无障碍名称也更容易区分） */}
      <PostFormatButton action="heading" label="插入标题" visible="h" onAction={onAction} />
      <select
        aria-label="标题级别"
        title="标题级别"
        value={headingLevel}
        onChange={(event) => onHeadingLevelChange(Number(event.target.value) || 2)}
        className="h-8 rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-1 font-mono text-caption text-[var(--sf-ink-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
      >
        {HEADING_LEVELS.map((level) => (
          <option key={level} value={level}>H{level}</option>
        ))}
      </select>
    </div>
  );
}
