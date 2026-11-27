import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useAdminPosts } from '../../hooks/domains/useAdminPosts';
import { useAiAssist } from '../../hooks/domains/useAiAssist';
import { cn } from '../../lib/utils';
import { showToast } from '../ui/Toast';
import ConfirmDialog from '../ui/ConfirmDialog';
import MediaLibrary from './MediaLibrary';
import AiArticleGenerator from './AiArticleGenerator';
import MarkdownPreview from './MarkdownPreview';
import { mediaService } from '../../lib/services/mediaService';
import { adminPostService, type Post } from '../../lib/services/adminPostService';
import type { AssistMetaResult } from '../../lib/services/aiAssistService';
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_SM,
  FIELD_CLS,
  FILTER_OFF,
  FILTER_ON,
  LABEL_CLS,
  filterLabels,
} from './post-manager/postStyles';
import {
  EDITOR_TABS,
  MOD_SHORTCUTS,
  buildMarkdownInsertion,
  clampIndex,
  draftHasSubstance,
  imageAltFromUrl,
  type EditorTab,
  type MarkdownAction,
  type PostFilter,
  type TextRange,
} from './post-manager/postMarkdownHelpers';
import {
  resolveModalKeyboardOwner,
  trapTabKey,
  useModalBehavior,
} from './post-manager/useAdminModalBehavior';
import PostListSection from './post-manager/PostListSection';
import PostAiSuggestionsPanel from './post-manager/PostAiSuggestionsPanel';
import PostMarkdownToolbar from './post-manager/PostMarkdownToolbar';

/*
 * 文章管理（后台）
 * - 只用 --sf-* 令牌：surface/canvas + 四档细线 + 三档墨色 + 单一强调色，圆角统一 3px（徽标 2px）；
 * - 列表：等宽表头小字 + 1px 细线，行 hover 只改底色；
 * - 状态徽标细线 chip：已发布 emerald、草稿 amber、已归档中性 ink-3；
 * - 弹窗为实底表面 + 细线，输入与 ui/Input 一致（控制线 + 强调色 focus 环）；
 * - 筛选/搜索/分页/编辑/保存/删除/AI 辅助与媒体库选择逻辑与改造前完全一致。
 */

type ConfirmState = {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
};

export default function PostManager() {
  const {
    posts,
    loading,
    error,
    filter,
    setFilter,
    query,
    setQuery,
    page,
    setPage,
    totalPages,
    editing,
    setEditing,
    saving,
    dirty,
    setDirty,
    allTags,
    selectedTagIds,
    setSelectedTagIds,
    fetchPosts,
    deletePost,
    savePost,
  } = useAdminPosts();

  const [confirmState, setConfirmState] = useState<ConfirmState>({ open: false, title: '', message: '', onConfirm: () => {} });
  const [imageUploading, setImageUploading] = useState(false);
  const [showAiGenerator, setShowAiGenerator] = useState(false);
  const [metaResult, setMetaResult] = useState<AssistMetaResult | null>(null);
  // 媒体库选择器有两种用途：回填封面 / 在光标处插入正文插图
  const [mediaTarget, setMediaTarget] = useState<'cover' | 'content' | null>(null);
  const showMediaLibrary = mediaTarget !== null;
  // 正文「编辑 / 预览」tab：默认编辑，打开弹窗时重置
  const [editorTab, setEditorTab] = useState<EditorTab>('edit');
  const [codeLanguage, setCodeLanguage] = useState('text');
  const [headingLevel, setHeadingLevel] = useState<number>(2);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const editorPanelRef = useRef<HTMLDivElement>(null);
  const mediaPanelRef = useRef<HTMLDivElement>(null);
  const editTabRef = useRef<HTMLButtonElement>(null);
  const previewTabRef = useRef<HTMLButtonElement>(null);
  // 工具条/快捷键插入与 AI 回写后要恢复的选区（内容坐标，重渲染后应用）
  const pendingSelectionRef = useRef<TextRange | null>(null);
  // 打开媒体库前记录的正文插入位置：弹窗会抢焦点，取不到 textarea 选区
  const pendingInsertRangeRef = useRef<TextRange | null>(null);
  const getEditorPanel = useCallback(() => editorPanelRef.current, []);
  const getMediaPanel = useCallback(() => mediaPanelRef.current, []);
  // 供键盘监听/确认回调读取的「最新保存中」状态（state 在闭包里可能过期）
  const savingRef = useRef(saving);
  // ConfirmDialog 是否真的处于打开状态：用它而不是查 DOM，退出动画期间不吞键盘
  const confirmOpenRef = useRef(confirmState.open);
  const { assisting, runMeta, runPolish, runContinue } = useAiAssist();

  useEffect(() => {
    savingRef.current = saving;
  }, [saving]);

  useEffect(() => {
    confirmOpenRef.current = confirmState.open;
  }, [confirmState.open]);

  const closeEditor = useCallback(() => {
    setEditing(null);
    setDirty(false);
  }, [setEditing, setDirty]);

  const closeMediaLibrary = useCallback(() => setMediaTarget(null), []);

  // 工具条 / 快捷键 / AI 回写后恢复光标或选区：
  // 受控 textarea 的值来自 state，只能在内容重渲染之后设置选区。
  useEffect(() => {
    const range = pendingSelectionRef.current;
    if (!range) return;
    const el = contentRef.current;
    if (!el || editorTab !== 'edit') return;
    pendingSelectionRef.current = null;
    const max = el.value.length;
    const start = Math.max(0, Math.min(range.start, max));
    const end = Math.max(start, Math.min(range.end, max));
    el.setSelectionRange(start, end);
  });

  // 统一关闭入口：有未保存的实质内容时先确认，空草稿/无改动直接关。
  // 取消、遮罩点击、Esc 全部走这里，保证三处行为一致。
  const requestCloseEditing = useCallback(() => {
    if (!editing) return;
    // 保存进行中禁止关闭：保存完成时会回写结果，提前关闭（或再开新文）会被误关
    if (saving) {
      showToast('文章保存中，完成后才能关闭', 'warning');
      return;
    }
    const needsConfirm = editing.id
      ? dirty
      : (dirty && draftHasSubstance(editing)) || selectedTagIds.length > 0;
    if (!needsConfirm) {
      closeEditor();
      return;
    }
    setConfirmState({
      open: true,
      title: '放弃未保存的修改？',
      message: '当前编辑有未保存的内容，关闭后这些修改会丢失。',
      confirmLabel: '放弃修改',
      danger: true,
      // 确认框打开期间保存也可能开始：真正关闭前再查一次保存锁
      onConfirm: () => {
        if (savingRef.current) {
          showToast('文章保存中，完成后才能关闭', 'warning');
          return;
        }
        closeEditor();
      },
    });
  }, [editing, saving, dirty, selectedTagIds, closeEditor]);

  // 编辑弹窗与媒体库弹窗各自把焦点送进去、锁滚动；关闭时按层归还焦点/恢复滚动
  useModalBehavior(editing !== null, getEditorPanel);
  useModalBehavior(showMediaLibrary, getMediaPanel);

  // 弹窗打开期间的 Esc / Tab 统一在 document 上处理（焦点在弹窗外也生效）。
  // 只有 PostManager 的弹窗是顶层 dialog 时才抢键盘：顶层是 ConfirmDialog 或外部
  // step-up 重验弹窗时一律让行，避免一次 Esc 同时关掉两层/覆盖上层 dialog 的语义。
  const anyModalOpen = editing !== null || showMediaLibrary;
  useEffect(() => {
    if (!anyModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const owner = resolveModalKeyboardOwner({
        ownPanels: [editorPanelRef.current, mediaPanelRef.current].filter(
          (panel): panel is HTMLDivElement => panel !== null,
        ),
        topPanel: showMediaLibrary ? mediaPanelRef.current : editorPanelRef.current,
        confirmOpen: confirmOpenRef.current,
      });
      if (owner !== 'self') return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (showMediaLibrary) closeMediaLibrary();
        else requestCloseEditing();
        return;
      }
      if (event.key !== 'Tab') return;
      const container = showMediaLibrary ? mediaPanelRef.current : editorPanelRef.current;
      if (container) trapTabKey(container, event);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [anyModalOpen, showMediaLibrary, closeMediaLibrary, requestCloseEditing]);

  // 粘贴/拖拽图片到正文：上传到媒体库后在光标处插入 Markdown 图片语法。
  // 插入 1024x0 缩略图（白名单见 pb_migrations/20260912000000），原图不直接进正文。
  const uploadAndInsertImage = async (file: File, textarea: HTMLTextAreaElement) => {
    const insertAt = textarea.selectionStart ?? Number.MAX_SAFE_INTEGER;
    setImageUploading(true);
    try {
      const asset = await mediaService.uploadAsset(file);
      const url = mediaService.getFileUrl(asset, '1024x0');
      // alt 回退文件名（媒体库上传时 alt 存的就是文件名，历史数据可能为空/空白）
      const alt = ((asset.alt || '').trim() || file.name || '图片').replace(/[[\]]/g, '');
      const snippet = `\n![${alt}](${url})\n`;
      // 上传期间用户可能继续输入，必须用函数式更新避免覆盖新内容
      setEditing((prev) => {
        if (!prev) return prev;
        const content = prev.content || '';
        const at = Math.min(insertAt, content.length);
        return { ...prev, content: content.slice(0, at) + snippet + content.slice(at) };
      });
      setDirty(true);
      showToast('图片已上传并插入正文', 'success');
    } catch (err) {
      showToast(err instanceof Error ? `图片上传失败：${err.message}` : '图片上传失败', 'error');
    } finally {
      setImageUploading(false);
    }
  };

  const pickImageFiles = (files: FileList | File[] | null): File[] => {
    if (!files) return [];
    return Array.from(files).filter((f) => f.type.startsWith('image/'));
  };

  const handleDelete = (id: string) => {
    setConfirmState({
      open: true,
      title: '确认删除',
      message: '确定要删除这篇文章吗？此操作不可撤销。',
      confirmLabel: '删除',
      danger: true,
      onConfirm: () => deletePost(id),
    });
  };

  const handleEdit = (post: Post) => {
    setEditing(post);
    setDirty(false);
  };

  const handleNew = () => {
    setEditing({
      title: '',
      slug: '',
      excerpt: '',
      content: '',
      cover: '',
      status: 'draft',
    });
    setDirty(true);
  };

  const handleSave = () => {
    // 提交中防重入：按钮禁用 + hook 内部同步锁双保险
    if (saving) return;
    void savePost();
  };

  /**
   * 打开媒体库：
   * - cover：选择封面（回填 cover 字段）；
   * - content：选择插图（在正文当前光标处插入 Markdown 图片语法）。
   * 打开前先记下 textarea 选区：媒体库弹窗会把焦点移走，之后取不到原位置。
   */
  const openMediaPicker = (target: 'cover' | 'content') => {
    if (target === 'content') {
      const el = contentRef.current;
      const length = (editing?.content || '').length;
      pendingInsertRangeRef.current = {
        start: clampIndex(el?.selectionStart ?? length, length),
        end: clampIndex(el?.selectionEnd ?? length, length),
      };
    }
    setMediaTarget(target);
  };

  const handleMediaSelect = (url: string) => {
    const target = mediaTarget;
    setMediaTarget(null);
    if (!editing || !target) return;
    if (target === 'cover') {
      setEditing((prev) => (prev ? { ...prev, cover: url } : prev));
      setDirty(true);
      return;
    }
    const anchor = pendingInsertRangeRef.current;
    pendingInsertRangeRef.current = null;
    const length = (editing.content || '').length;
    const start = clampIndex(anchor?.start ?? length, length);
    const end = clampIndex(anchor?.end ?? start, length);
    // 与拖拽上传同一条渲染管线：GitHub 风格 ![alt](url)
    applyContentText(start, end, `![${imageAltFromUrl(url)}](${url})`);
  };

  // ---------- AI 辅助写作 ----------

  const editingOpen = editing !== null;
  useEffect(() => {
    if (!editingOpen) setMetaResult(null);
    // 每次打开/切换编辑对象都回到编辑 tab，避免上次停在预览态
    if (editingOpen) setEditorTab('edit');
  }, [editingOpen]);

  /** 回填单个字段并标记未保存（弹窗关闭时会清空 AI 建议） */
  const patchEditing = (patch: Partial<Post>) => {
    setEditing((prev) => (prev ? ({ ...prev, ...patch } as Post) : prev));
    setDirty(true);
  };

  /**
   * 工具条 / 快捷键写正文：替换 [start, end) 并恢复光标（受控值只来自 editing.content）。
   * 先走 textarea.setRangeText 的原生编辑管线，让浏览器撤销栈保留这一步；
   * 随后 React 拿到同样的内容就不会再写 DOM，光标由上面的 selection effect 恢复。
   */
  const applyContentText = (start: number, end: number, text: string, selection?: TextRange) => {
    const el = contentRef.current;
    const base = el?.value ?? editing?.content ?? '';
    const from = clampIndex(start, base.length);
    const to = clampIndex(end, base.length);
    const next = base.slice(0, from) + text + base.slice(to);
    if (el && el.value === base) el.setRangeText(text, from, to, 'end');
    pendingSelectionRef.current = {
      start: from + (selection?.start ?? text.length),
      end: from + (selection?.end ?? text.length),
    };
    setEditing((prev) => (prev ? { ...prev, content: next } : prev));
    setDirty(true);
  };

  /**
   * 工具条 / 快捷键共用的入口：读当前选区 → 生成片段 → 写回正文并保持选区。
   * textarea 在预览 tab 里隐藏，此时工具条本身不可见，不需要额外限制。
   */
  const applyMarkdownAction = (action: MarkdownAction) => {
    const el = contentRef.current;
    if (!el) return;
    const content = el.value;
    const start = clampIndex(el.selectionStart ?? content.length, content.length);
    const end = clampIndex(el.selectionEnd ?? start, content.length);
    const insertion = buildMarkdownInsertion(action, content, { start, end }, {
      language: codeLanguage,
      headingLevel,
    });
    if (!insertion) return;
    applyContentText(insertion.start, insertion.end, insertion.text, insertion.selection);
    el.focus();
  };

  /** 正文快捷键：Cmd/Ctrl+B/I/K/E 与 Shift+Enter（输入法组合期间全部让行） */
  const handleContentKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey) {
      const action = MOD_SHORTCUTS[event.key.toLowerCase()];
      if (action) {
        event.preventDefault();
        applyMarkdownAction(action);
      }
      return;
    }
    if (event.shiftKey && !event.altKey && event.key === 'Enter') {
      event.preventDefault();
      applyMarkdownAction('codeBlock');
    }
  };

  /** tablist 方向键 / Home / End：切换 tab 并把焦点送到新 tab（roving tabindex） */
  const handleEditorTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const current = EDITOR_TABS.indexOf(editorTab);
    let next: number;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % EDITOR_TABS.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + EDITOR_TABS.length) % EDITOR_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = EDITOR_TABS.length - 1;
    else return;
    event.preventDefault();
    const target = EDITOR_TABS[next];
    setEditorTab(target);
    (target === 'edit' ? editTabRef : previewTabRef).current?.focus();
  };

  /** 在正文 [start, end) 区间写入 text；函数式更新避免覆盖异步等待期间的新输入 */
  const replaceContentRange = (start: number, end: number, text: string, selection?: TextRange) => {
    const length = (contentRef.current?.value ?? editing?.content ?? '').length;
    setEditing((prev) => {
      if (!prev) return prev;
      const content = prev.content || '';
      const from = Math.max(0, Math.min(start, content.length));
      const to = Math.max(from, Math.min(end, content.length));
      return { ...prev, content: content.slice(0, from) + text + content.slice(to) };
    });
    const anchor = clampIndex(start, length);
    pendingSelectionRef.current = {
      start: anchor + (selection?.start ?? text.length),
      end: anchor + (selection?.end ?? text.length),
    };
    setDirty(true);
    // AI 结果在预览 tab 里看不到：成功后切回编辑，让用户直接确认/继续修改
    setEditorTab('edit');
  };

  /** 取正文 textarea 当前选区（两个下标相等表示无选区） */
  const readSelection = () => {
    const el = contentRef.current;
    const content = editing?.content || '';
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? 0;
    return { content, start, end, selected: end > start ? content.slice(start, end) : '' };
  };

  const handleAiMeta = async () => {
    if (!editing) return;
    if (!editing.title?.trim() && !editing.content?.trim()) {
      showToast('请先填写标题或正文，AI 才能给出建议', 'error');
      return;
    }
    try {
      const result = await runMeta(editing.title || '', editing.content || '');
      setMetaResult(result);
      showToast('已生成标题与摘要建议，点击即可回填', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'AI 生成失败', 'error');
    }
  };

  // 列表行"AI 优化"：直接打开该文的编辑弹窗并对其跑 meta 建议（无需先点编辑再点工具条）
  const handleAiOptimize = async (post: Post) => {
    setEditing(post);
    setDirty(false);
    setMetaResult(null);
    if (!post.title?.trim() && !post.content?.trim()) {
      showToast('该文缺少标题与正文，AI 无法给出建议', 'info');
      return;
    }
    try {
      const result = await runMeta(post.title || '', post.content || '');
      setMetaResult(result);
      showToast('已生成标题与摘要建议，点击即可回填', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'AI 生成失败', 'error');
    }
  };

  const handleAiPolish = async () => {
    if (!editing) return;
    const { start, end, selected } = readSelection();
    if (!selected.trim()) {
      showToast('请先在正文中选中要润色的文字', 'error');
      return;
    }
    try {
      const { text } = await runPolish(selected);
      // 只替换正文选区：标题/摘要/标签等其它未保存字段保持原样；结果选中便于二次修改
      replaceContentRange(start, end, text, { start: 0, end: text.length });
      showToast('已用 AI 润色结果替换选中文字', 'success');
    } catch (err) {
      // service 已把 AI_* / step-up / 字段校验错误翻译成中文，这里原样透出
      showToast(err instanceof Error ? err.message : 'AI 润色失败', 'error');
    }
  };

  const handleAiContinue = async () => {
    if (!editing) return;
    const { content, start, end, selected } = readSelection();
    if (!content.trim()) {
      showToast('请先填写正文内容，AI 才能续写', 'error');
      return;
    }
    const hasSelection = !!contentRef.current && end > start;
    // 有选区时以选区为锚点，否则用文末 200 字作为上下文
    const anchor = hasSelection ? selected : content.slice(-200);
    try {
      const { text } = await runContinue(content, anchor);
      // 有选区插到选区之后，无选区追加到文末
      const at = hasSelection ? end : content.length;
      replaceContentRange(at, at, text);
      showToast('已插入 AI 续写内容', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'AI 续写失败', 'error');
    }
  };

  const handleApplyTitle = (title: string) => {
    patchEditing({ title });
    showToast('已回填标题', 'success');
  };

  const applyExcerpt = (excerpt: string) => {
    patchEditing({ excerpt });
    showToast('已回填摘要', 'success');
  };

  const handleApplyExcerpt = () => {
    const excerpt = metaResult?.excerpt || '';
    if (!excerpt) return;
    // 已有内容时先确认，避免覆盖人工撰写的结果
    if ((editing?.excerpt || '').trim()) {
      setConfirmState({
        open: true,
        title: '覆盖摘要',
        message: '摘要已有内容，确定用 AI 建议覆盖吗？',
        onConfirm: () => applyExcerpt(excerpt),
      });
      return;
    }
    applyExcerpt(excerpt);
  };

  // 按 name 忽略大小写匹配现有标签，命中的并入已选标签（不改动未命中的项）
  const handleApplyTags = () => {
    const names = metaResult?.tag_names || [];
    if (names.length === 0) return;
    const normalized = names.map((name) => name.trim().toLowerCase());
    const matched = allTags.filter((tag) => normalized.includes(tag.name.trim().toLowerCase()));
    if (matched.length === 0) {
      showToast('AI 建议的标签未匹配到现有标签', 'info');
      return;
    }
    const toAdd = matched.filter((tag) => !selectedTagIds.includes(tag.id)).map((tag) => tag.id);
    if (toAdd.length === 0) {
      showToast('AI 建议的标签已在选中列表中', 'info');
      return;
    }
    setSelectedTagIds([...selectedTagIds, ...toAdd]);
    setDirty(true);
    showToast(`已并入 ${toAdd.length} 个标签`, 'success');
  };

  const handleApplySeoDescription = () => {
    const seoDescription = metaResult?.seo_description || '';
    if (!seoDescription) return;
    patchEditing({ seo_description: seoDescription });
    showToast('已回填 SEO 描述', 'success');
  };

  // AI 生成成功后按 id 取回完整文章（含正文）打开编辑弹窗供人工审阅；
  // 取回失败则仅刷新列表，文章已在服务端落库，不会丢。
  const handleAiCreated = async (created: { id: string }) => {
    try {
      const full = await adminPostService.getPostById(created.id);
      setEditing(full);
      setDirty(false);
    } catch (err) {
      console.error('获取 AI 生成文章失败:', err);
      showToast('文章已生成，正在刷新列表', 'warning');
      fetchPosts();
    }
  };

  const filteredPosts = useMemo(() => {
    return posts;
  }, [posts]);

  return (
    <div className="min-w-0 space-y-3">
      {/* 工具栏 */}
      <div className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(['all', 'published', 'draft', 'archived'] as PostFilter[]).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={cn(
                  'min-h-10 rounded-[3px] border px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]',
                  filter === f ? FILTER_ON : FILTER_OFF
                )}
              >
                {filterLabels[f]}
              </button>
            ))}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <input
              type="text"
              placeholder="搜索文章..."
              aria-label="搜索文章"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className={cn(FIELD_CLS, 'w-full py-2 sm:w-auto sm:min-w-[200px]')}
            />
            <button onClick={handleNew} className={cn(BTN_BASE, BTN_PRIMARY, BTN_SM)}>
              + 新建文章
            </button>
            <button
              onClick={() => setShowAiGenerator(true)}
              className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}
              title="用 AI 依据主题与大纲生成草稿"
            >
              ✨ AI 生成
            </button>
          </div>
        </div>
      </div>

      <PostListSection
        posts={filteredPosts}
        loading={loading}
        error={error}
        page={page}
        totalPages={totalPages}
        assisting={assisting}
        onSetPage={setPage}
        onRetry={() => { void fetchPosts(); }}
        onAiOptimize={handleAiOptimize}
        onEdit={handleEdit}
        onDelete={handleDelete}
      />

      {/* 编辑弹窗 */}
      <AnimatePresence>
        {editing && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-stretch justify-center overflow-y-auto bg-[var(--sf-scrim)] p-0 sm:items-center sm:p-4"
            onClick={requestCloseEditing}
          >
            <motion.div
              ref={editorPanelRef}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              onClick={(e) => e.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-labelledby="post-manager-title"
              tabIndex={-1}
              className="flex min-h-[var(--vvh,100dvh)] w-full max-w-4xl flex-col overflow-hidden rounded-none border border-[var(--sf-line)] bg-[var(--sf-surface)] p-4 sm:min-h-0 sm:rounded-[3px] sm:p-6"
            >
              <h2 id="post-manager-title" className="mb-4 break-words border-b border-[var(--sf-line)] pb-3 text-base font-bold tracking-tight text-[var(--sf-ink)] [overflow-wrap:anywhere]">
                {editing.id ? '编辑文章' : '新建文章'}
              </h2>

              {/* AI 工具条：三个动作共用 assisting 状态防重入 */}
              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">AI</span>
                <button
                  type="button"
                  onClick={handleAiMeta}
                  disabled={assisting !== null}
                  aria-busy={assisting === 'meta'}
                  className={cn(BTN_BASE, BTN_QUIET, 'min-h-8 px-2.5 text-caption')}
                >
                  {assisting === 'meta' ? '生成中…' : 'AI 标题/摘要/标签'}
                </button>
                <button
                  type="button"
                  onClick={handleAiPolish}
                  disabled={assisting !== null}
                  aria-busy={assisting === 'polish'}
                  className={cn(BTN_BASE, BTN_QUIET, 'min-h-8 px-2.5 text-caption')}
                >
                  {assisting === 'polish' ? '生成中…' : 'AI 润色'}
                </button>
                <button
                  type="button"
                  onClick={handleAiContinue}
                  disabled={assisting !== null}
                  aria-busy={assisting === 'continue'}
                  className={cn(BTN_BASE, BTN_QUIET, 'min-h-8 px-2.5 text-caption')}
                >
                  {assisting === 'continue' ? '生成中…' : 'AI 续写'}
                </button>
              </div>

              {metaResult && (
                <PostAiSuggestionsPanel
                  metaResult={metaResult}
                  onDismiss={() => setMetaResult(null)}
                  onApplyTitle={handleApplyTitle}
                  onApplyExcerpt={handleApplyExcerpt}
                  onApplyTags={handleApplyTags}
                  onApplySeoDescription={handleApplySeoDescription}
                />
              )}
              
              <div className="grid gap-3 md:grid-cols-2 md:gap-4">
                <div className="space-y-3">
                  <div>
                    <label htmlFor="post-manager-title-field" className={LABEL_CLS}>标题</label>
                    <input
                      id="post-manager-title-field"
                      type="text"
                      data-dialog-autofocus
                      value={editing.title}
                      onChange={(e) => { setEditing({ ...editing, title: e.target.value }); setDirty(true); }}
                      className={FIELD_CLS}
                    />
                  </div>
                  <div>
                    <label htmlFor="post-manager-slug" className={LABEL_CLS}>Slug</label>
                    <input
                      id="post-manager-slug"
                      type="text"
                      value={editing.slug}
                      onChange={(e) => { setEditing({ ...editing, slug: e.target.value }); setDirty(true); }}
                      className={cn(FIELD_CLS, 'font-mono')}
                    />
                  </div>
                  <div>
                    <label htmlFor="post-manager-excerpt" className={LABEL_CLS}>摘要</label>
                    <textarea
                      id="post-manager-excerpt"
                      value={editing.excerpt || ''}
                      onChange={(e) => { setEditing({ ...editing, excerpt: e.target.value }); setDirty(true); }}
                      rows={3}
                      className={cn(FIELD_CLS, 'min-h-[80px] resize-y')}
                    />
                  </div>
                  <div>
                    <label htmlFor="post-manager-cover" className={LABEL_CLS}>封面</label>
                    <div className="flex gap-2">
                      <input
                        id="post-manager-cover"
                        type="text"
                        value={editing.cover || ''}
                        onChange={(e) => { setEditing({ ...editing, cover: e.target.value }); setDirty(true); }}
                        className={FIELD_CLS}
                        placeholder="封面图片 URL"
                      />
                      <button
                        onClick={() => openMediaPicker('cover')}
                        className={cn(BTN_BASE, BTN_QUIET, 'min-h-[40px] shrink-0 px-3 text-caption')}
                      >
                        选择
                      </button>
                    </div>
                  </div>
                </div>
                
                <div className="space-y-3">
                  <div>
                    <label htmlFor="post-manager-status" className={LABEL_CLS}>状态</label>
                    <select
                      id="post-manager-status"
                      value={editing.status}
                      onChange={(e) => { setEditing({ ...editing, status: e.target.value as Post['status'] }); setDirty(true); }}
                      className={FIELD_CLS}
                    >
                      <option value="draft">草稿</option>
                      <option value="published">已发布</option>
                      <option value="archived">已归档</option>
                    </select>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-2">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={(editing as any).is_pinned || false}
                        onChange={(e) => { setEditing({ ...editing, is_pinned: e.target.checked } as any); setDirty(true); }}
                        className="h-4 w-4 rounded-[2px] border-[var(--sf-line-control)] accent-[var(--sf-accent)]"
                      />
                      <span className="text-label text-[var(--sf-ink)]">置顶</span>
                    </label>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={(editing as any).is_featured || false}
                        onChange={(e) => { setEditing({ ...editing, is_featured: e.target.checked } as any); setDirty(true); }}
                        className="h-4 w-4 rounded-[2px] border-[var(--sf-line-control)] accent-[var(--sf-accent)]"
                      />
                      <span className="text-label text-[var(--sf-ink)]">精选</span>
                    </label>
                  </div>
                  <div>
                    <span className={LABEL_CLS}>标签</span>
                    <div className="flex flex-wrap gap-1.5">
                      {allTags.map((tag) => (
                        <button
                          key={tag.id}
                          onClick={() => {
                            const newIds = selectedTagIds.includes(tag.id)
                              ? selectedTagIds.filter(id => id !== tag.id)
                              : [...selectedTagIds, tag.id];
                            setSelectedTagIds(newIds);
                            setDirty(true);
                          }}
                          aria-pressed={selectedTagIds.includes(tag.id)}
                          className={cn(
                            'break-words rounded-[3px] border px-2 py-0.5 font-mono text-caption tracking-[0.04em] transition-colors [overflow-wrap:anywhere]',
                            selectedTagIds.includes(tag.id)
                              ? 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
                              : 'border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]'
                          )}
                        >
                          {tag.name}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
              
              <div className="mt-3">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="post-manager-content" className={cn(LABEL_CLS, 'mb-0')}>内容</label>
                  <div
                    role="tablist"
                    aria-label="正文视图"
                    className="flex overflow-hidden rounded-[3px] border border-[var(--sf-line)]"
                  >
                    {EDITOR_TABS.map((tab) => {
                      const selected = editorTab === tab;
                      return (
                        <button
                          key={tab}
                          ref={tab === 'edit' ? editTabRef : previewTabRef}
                          type="button"
                          role="tab"
                          id={`post-manager-tab-${tab}`}
                          aria-selected={selected}
                          aria-controls={`post-manager-tabpanel-${tab}`}
                          tabIndex={selected ? 0 : -1}
                          onClick={() => setEditorTab(tab)}
                          onKeyDown={handleEditorTabKeyDown}
                          className={cn(
                            'min-h-8 px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]',
                            selected
                              ? 'bg-[var(--sf-accent)] text-[var(--sf-on-accent)]'
                              : 'bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:text-[var(--sf-ink)]',
                          )}
                        >
                          {tab === 'edit' ? '编辑' : '预览'}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div
                  role="tabpanel"
                  id="post-manager-tabpanel-edit"
                  aria-labelledby="post-manager-tab-edit"
                  hidden={editorTab !== 'edit'}
                  className="min-w-0"
                >
                  <PostMarkdownToolbar
                    codeLanguage={codeLanguage}
                    onCodeLanguageChange={setCodeLanguage}
                    headingLevel={headingLevel}
                    onHeadingLevelChange={setHeadingLevel}
                    onAction={applyMarkdownAction}
                    onOpenImagePicker={() => openMediaPicker('content')}
                  />

                  <textarea
                    id="post-manager-content"
                    ref={contentRef}
                    value={editing.content || ''}
                    onChange={(e) => { setEditing({ ...editing, content: e.target.value }); setDirty(true); }}
                    onKeyDown={handleContentKeyDown}
                    onPaste={(e) => {
                      const files = pickImageFiles(e.clipboardData?.files ?? null);
                      if (files.length === 0) return;
                      e.preventDefault();
                      files.forEach((f) => { void uploadAndInsertImage(f, e.currentTarget); });
                    }}
                    onDrop={(e) => {
                      const files = pickImageFiles(e.dataTransfer?.files ?? null);
                      if (files.length === 0) return;
                      e.preventDefault();
                      files.forEach((f) => { void uploadAndInsertImage(f, e.currentTarget); });
                    }}
                    onDragOver={(e) => {
                      // 只有拖拽文件时才拦截默认行为，避免影响文本拖选
                      if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault();
                    }}
                    placeholder={imageUploading ? '图片上传中…' : '支持 Markdown；可直接粘贴或拖拽图片到此处上传'}
                    rows={12}
                    className={cn(FIELD_CLS, 'min-h-[240px] resize-y font-mono text-caption leading-relaxed')}
                  />
                </div>

                <div
                  role="tabpanel"
                  id="post-manager-tabpanel-preview"
                  aria-labelledby="post-manager-tab-preview"
                  hidden={editorTab !== 'preview'}
                  tabIndex={0}
                  className="max-h-[50vh] min-h-[240px] min-w-0 overflow-auto rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
                >
                  {editorTab === 'preview' ? (
                    <MarkdownPreview content={editing.content || ''} />
                  ) : null}
                </div>
              </div>
              
              <div className="mt-4 flex flex-col-reverse gap-2 border-t border-[var(--sf-line)] pt-3 sm:flex-row sm:justify-end">
                <button type="button" onClick={requestCloseEditing} className={cn(BTN_BASE, BTN_QUIET, BTN_SM)}>
                  取消
                </button>
                <button type="button" onClick={handleSave} disabled={saving} className={cn(BTN_BASE, BTN_PRIMARY, BTN_SM)}>
                  {saving ? '保存中...' : '保存文章'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 媒体库选择器 */}
      {showMediaLibrary && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--sf-scrim)] p-3 sm:p-4"
          onClick={closeMediaLibrary}
        >
          <div
            ref={mediaPanelRef}
            role="dialog"
            aria-modal="true"
            aria-label={mediaTarget === 'content' ? '选择正文图片' : '选择封面图片'}
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-line)] px-3 py-2.5 sm:px-4">
              <h3 className="break-words text-sm font-bold tracking-tight text-[var(--sf-ink)]">
                {mediaTarget === 'content' ? '选择正文图片' : '选择封面图片'}
              </h3>
              <button
                type="button"
                data-dialog-autofocus
                onClick={closeMediaLibrary}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[3px] border border-[var(--sf-line)] text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-line-control)] hover:text-[var(--sf-ink)]"
                title="关闭"
                aria-label="关闭"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="max-h-[calc(90vh-60px)] min-h-0 overflow-auto p-3 sm:p-4">
              <MediaLibrary onSelect={handleMediaSelect} onClose={closeMediaLibrary} />
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmState.open}
        title={confirmState.title}
        message={confirmState.message}
        confirmLabel={confirmState.confirmLabel}
        danger={confirmState.danger}
        onConfirm={() => {
          const action = confirmState.onConfirm;
          setConfirmState(s => ({ ...s, open: false }));
          action();
        }}
        onCancel={() => setConfirmState(s => ({ ...s, open: false }))}
      />

      <AiArticleGenerator
        open={showAiGenerator}
        onClose={() => setShowAiGenerator(false)}
        onCreated={handleAiCreated}
      />
    </div>
  );
}
