import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      // 隐藏的 tabpanel（编辑 / 预览）里的控件不参与 Tab 循环
      !element.closest('[hidden]') &&
      !element.hasAttribute('hidden') &&
      !element.classList.contains('hidden') &&
      element.getAttribute('aria-hidden') !== 'true',
  );
}

/** Tab / Shift+Tab 在弹窗内首尾循环；焦点逃逸时拉回弹窗内。 */
export function trapTabKey(container: HTMLElement, event: KeyboardEvent) {
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;

  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }

  if (event.shiftKey) {
    if (active === first) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** 元素是否仍参与可见布局（display:none / visibility:hidden / 完全透明 / hidden 属性都算不可见）。 */
function isElementVisible(element: HTMLElement): boolean {
  if (element.hasAttribute('hidden')) return false;
  const view = element.ownerDocument.defaultView;
  const style = view ? view.getComputedStyle(element) : null;
  if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
    return false;
  }
  return true;
}

/** 有效层级：行内 z-index 优先，其次计算样式；无法解析按 0 处理。 */
function effectiveZIndex(element: HTMLElement | null): number {
  if (!element) return 0;
  const inline = Number.parseInt(element.style.zIndex, 10);
  if (Number.isFinite(inline)) return inline;
  const view = element.ownerDocument.defaultView;
  const computed = view ? Number.parseInt(view.getComputedStyle(element).zIndex, 10) : Number.NaN;
  return Number.isFinite(computed) ? computed : 0;
}

/**
 * 元素所在的层叠高度：取自身与祖先里最大的 z-index。
 * dialog 的层级往往挂在外层遮罩上（例如 step-up 的 `z-[var(--z-modal-top)]` 在 role=dialog 的父层），
 * 只看 dialog 自身会得到 0，误判成「比编辑器低」。
 */
function stackingZIndex(element: HTMLElement | null): number {
  let max = 0;
  let node: HTMLElement | null = element;
  while (node) {
    const z = effectiveZIndex(node);
    if (z > max) max = z;
    node = node.parentElement;
  }
  return max;
}

export type ModalKeyboardOwner = 'self' | 'confirm' | 'other';

/**
 * 判断键盘事件该由谁处理，只有 PostManager 的弹窗在最顶层时才抢 Esc/Tab：
 * - 'confirm'：自己的 ConfirmDialog 打开中，由它处理（关闭、Tab 循环）；
 * - 'other'：另一层 aria-modal dialog 位于编辑器之上（如 StepUpRecoveryModal），
 *   必须让行——不 preventDefault、不抢焦点、不关闭编辑器；
 * - 'self'：编辑弹窗/媒体库是当前最顶层，由 PostManager 处理。
 */
export function resolveModalKeyboardOwner(params: {
  ownPanels: HTMLElement[];
  topPanel: HTMLElement | null;
  confirmOpen: boolean;
}): ModalKeyboardOwner {
  if (params.confirmOpen) return 'confirm';
  const { ownPanels } = params;
  if (ownPanels.length === 0) return 'self';
  const topPanel = params.topPanel ?? ownPanels[ownPanels.length - 1];
  const topOverlay = topPanel.parentElement ?? topPanel;
  const ownZ = stackingZIndex(topPanel);
  const active = document.activeElement as HTMLElement | null;

  const externalDialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
  ).filter(
    (element) =>
      !ownPanels.some(
        (panel) => element === panel || element.contains(panel) || panel.contains(element),
      ) && isElementVisible(element),
  );

  for (const element of externalDialogs) {
    // 焦点已经进入外部 dialog：用户正在操作那一层，无条件让行
    if (active && element.contains(active)) return 'other';
    const externalZ = stackingZIndex(element);
    if (externalZ > ownZ) return 'other';
    // 层级相同或都无法解析时按文档顺序：后挂载的弹窗视为上层
    if (
      externalZ === ownZ &&
      (topOverlay.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    ) {
      return 'other';
    }
  }

  return 'self';
}

// 背景滚动锁：编辑弹窗与媒体库弹窗可能叠加，按引用计数恢复原 overflow
let bodyScrollLocks = 0;
let bodyOverflowBeforeLock = '';

function lockBodyScroll(): () => void {
  if (typeof document === 'undefined') return () => {};
  if (bodyScrollLocks === 0) {
    bodyOverflowBeforeLock = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  bodyScrollLocks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bodyScrollLocks = Math.max(0, bodyScrollLocks - 1);
    if (bodyScrollLocks === 0) document.body.style.overflow = bodyOverflowBeforeLock;
  };
}

/** 打开时把焦点送进弹窗并锁滚动，关闭时归还焦点并恢复滚动。 */
export function useModalBehavior(open: boolean, getContainer: () => HTMLElement | null) {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    const unlock = lockBodyScroll();

    const container = getContainer();
    if (container) {
      const target =
        container.querySelector<HTMLElement>('[data-dialog-autofocus]') ??
        getFocusableElements(container)[0] ??
        container;
      target.focus();
    }

    return () => {
      unlock();
      const previous = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open, getContainer]);
}
