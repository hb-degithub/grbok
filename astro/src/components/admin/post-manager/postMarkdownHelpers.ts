import type { Post } from '../../../lib/services/adminPostService';

export type PostDraft = Omit<Post, 'id' | 'created' | 'updated' | 'author' | 'published_at' | 'views'> & { id?: string };
export type PostFilter = 'all' | 'published' | 'draft' | 'archived';

// ---------- Markdown 写作台：工具条 / 快捷键插入 ----------

export type EditorTab = 'edit' | 'preview';

export type MarkdownAction =
  | 'bold'
  | 'italic'
  | 'inlineCode'
  | 'codeBlock'
  | 'link'
  | 'table'
  | 'quote'
  | 'orderedList'
  | 'unorderedList'
  | 'heading';

/** 正文里的一段字符区间（内容坐标） */
export interface TextRange {
  start: number;
  end: number;
}

/** 一次 Markdown 插入：替换原文 [start,end)，写入 text，并在插入文本内恢复选区 */
export interface MarkdownInsertion {
  start: number;
  end: number;
  text: string;
  /** 相对插入文本起点的选区（最终内容坐标 = start + selection.start） */
  selection: TextRange;
}

export const EDITOR_TABS: EditorTab[] = ['edit', 'preview'];

/** Cmd/Ctrl + 字母 → 格式化动作；输入法组合期间不生效（见 onKeyDown 守卫） */
export const MOD_SHORTCUTS: Record<string, MarkdownAction> = {
  b: 'bold',
  i: 'italic',
  k: 'link',
  e: 'inlineCode',
};

/** 代码块语言：默认 text（纯文本围栏），其余与前台高亮语言对齐 */
export const CODE_LANGUAGES: Array<{ value: string; label: string }> = [
  { value: 'text', label: 'text' },
  { value: 'javascript', label: 'javascript' },
  { value: 'typescript', label: 'typescript' },
  { value: 'tsx', label: 'tsx' },
  { value: 'jsx', label: 'jsx' },
  { value: 'python', label: 'python' },
  { value: 'bash', label: 'bash' },
  { value: 'json', label: 'json' },
  { value: 'html', label: 'html' },
  { value: 'css', label: 'css' },
  { value: 'sql', label: 'sql' },
  { value: 'go', label: 'go' },
  { value: 'rust', label: 'rust' },
  { value: 'java', label: 'java' },
  { value: 'yaml', label: 'yaml' },
  { value: 'markdown', label: 'markdown' },
  { value: 'diff', label: 'diff' },
];

// 正文渲染只放行 h2–h4（见 lib/markdown.ts 的净化白名单），H1 会退化成普通段落
export const HEADING_LEVELS = [2, 3, 4] as const;

export const TABLE_SNIPPET = '| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |';

export function clampIndex(value: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.max(0, Math.min(value, max));
}

/** 行内包裹：有选区就包住选区，没有选区就插入占位文本并选中它（直接打字即可替换）。 */
function wrapInsertion(
  content: string,
  range: TextRange,
  before: string,
  after: string,
  placeholder: string,
): MarkdownInsertion {
  const selected = content.slice(range.start, range.end);
  const inner = selected || placeholder;
  return {
    start: range.start,
    end: range.end,
    text: before + inner + after,
    selection: { start: before.length, end: before.length + inner.length },
  };
}

/** 按行插入前缀（引用 / 列表 / 标题）：选区跨行时逐行处理。 */
function lineInsertion(
  content: string,
  range: TextRange,
  prefix: (lineIndex: number) => string,
): MarkdownInsertion {
  // 选区可能落在行中间：先扩到整行，避免把前缀插进句子中间
  const lineStart = content.lastIndexOf('\n', Math.max(0, range.start - 1)) + 1;
  const newlineIndex = content.indexOf('\n', range.end);
  const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
  const text = content
    .slice(lineStart, lineEnd)
    .split('\n')
    .map((line, index) => prefix(index) + line)
    .join('\n');
  return {
    start: lineStart,
    end: lineEnd,
    text,
    selection: { start: 0, end: text.length },
  };
}

/**
 * 块级插入（围栏代码块 / 表格）：前后按需补空行，
 * 保证围栏与表格不会被上一段文字吞掉、无法解析成独立块。
 */
function blockInsertion(
  content: string,
  range: TextRange,
  block: string,
  caret: number = block.length,
): MarkdownInsertion {
  const head = content.slice(0, range.start);
  const tail = content.slice(range.end);
  const leading =
    head.length > 0 && !head.endsWith('\n\n') ? (head.endsWith('\n') ? '\n' : '\n\n') : '';
  const trailing =
    tail.length > 0 && !tail.startsWith('\n\n') ? (tail.startsWith('\n') ? '\n' : '\n\n') : '';
  const offset = leading.length + caret;
  return {
    start: range.start,
    end: range.end,
    text: leading + block + trailing,
    selection: { start: offset, end: offset },
  };
}

function codeBlockInsertion(content: string, range: TextRange, language: string): MarkdownInsertion {
  const fence = '```' + language;
  const selected = content.slice(range.start, range.end);
  // 有选区：把选区整段变成代码；无选区：插入空围栏并把光标停在中间空行
  const block = selected ? fence + '\n' + selected + '\n```' : fence + '\n\n```';
  const caret = selected ? block.length : fence.length + 1;
  return blockInsertion(content, range, block, caret);
}

function linkInsertion(content: string, range: TextRange): MarkdownInsertion {
  const selected = content.slice(range.start, range.end);
  const label = selected || '链接文字';
  const url = 'https://';
  return {
    start: range.start,
    end: range.end,
    text: `[${label}](${url})`,
    // 选中协议占位符：直接粘贴或输入地址即可覆盖
    selection: { start: label.length + 3, end: label.length + 3 + url.length },
  };
}

/** 按动作生成插入片段；返回 null 表示该动作不写正文（例如图片走媒体库） */
export function buildMarkdownInsertion(
  action: MarkdownAction,
  content: string,
  range: TextRange,
  options: { language: string; headingLevel: number },
): MarkdownInsertion | null {
  switch (action) {
    case 'bold':
      return wrapInsertion(content, range, '**', '**', '加粗文本');
    case 'italic':
      return wrapInsertion(content, range, '*', '*', '斜体文本');
    case 'inlineCode':
      return wrapInsertion(content, range, '`', '`', '代码');
    case 'codeBlock':
      return codeBlockInsertion(content, range, options.language || 'text');
    case 'link':
      return linkInsertion(content, range);
    case 'table':
      return blockInsertion(content, range, TABLE_SNIPPET);
    case 'quote':
      return lineInsertion(content, range, () => '> ');
    case 'unorderedList':
      return lineInsertion(content, range, () => '- ');
    case 'orderedList':
      return lineInsertion(content, range, (index) => `${index + 1}. `);
    case 'heading': {
      const level = Math.max(1, Math.min(6, options.headingLevel));
      return lineInsertion(content, range, () => '#'.repeat(level) + ' ');
    }
    default:
      return null;
  }
}

/** 媒体库只回传 URL：alt 用文件名兜底，与拖拽上传的 alt 回退保持一致 */
export function imageAltFromUrl(url: string): string {
  try {
    const path = url.split('?')[0].split('#')[0];
    const name = decodeURIComponent(path.split('/').pop() || '');
    return name.replace(/\.[a-z0-9]+$/i, '') || '图片';
  } catch {
    return '图片';
  }
}

// 判断草稿是否已有「实质内容」：决定关闭时要不要弹确认
const SUBSTANTIVE_FIELDS = [
  'title',
  'slug',
  'excerpt',
  'content',
  'cover',
  'seo_title',
  'seo_description',
  'seo_keywords',
] as const;

export function draftHasSubstance(draft: Post | PostDraft): boolean {
  const record = draft as unknown as Record<string, unknown>;
  if (SUBSTANTIVE_FIELDS.some((field) => String(record[field] ?? '').trim() !== '')) return true;
  if (draft.status && draft.status !== 'draft') return true;
  if (draft.is_pinned || draft.is_featured) return true;
  return false;
}
