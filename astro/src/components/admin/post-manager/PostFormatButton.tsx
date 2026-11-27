import React from 'react';
import { FORMAT_BTN_CLS } from './postStyles';
import type { MarkdownAction } from './postMarkdownHelpers';

interface PostFormatButtonProps {
  action: MarkdownAction;
  /** 无障碍名称（工具条按钮全部用 aria-label 暴露动作名） */
  label: string;
  /** 快捷键提示，写进 title */
  shortcut?: string;
  visible?: React.ReactNode;
  onAction: (action: MarkdownAction) => void;
}

/** 工具条按钮：mousedown 不抢焦点，保证 textarea 的选区在点击时仍然有效 */
export default function PostFormatButton({
  action,
  label,
  shortcut,
  visible,
  onAction,
}: PostFormatButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={shortcut ? `${label}（${shortcut}）` : label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onAction(action)}
      className={FORMAT_BTN_CLS}
    >
      {visible ?? label}
    </button>
  );
}
