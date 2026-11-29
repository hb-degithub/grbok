import { useEffect, useRef } from 'react';
import useBreakpoint from '../../hooks/useBreakpoint';

/**
 * 展示页 Hero 的交互提示环（轻场景 + 零 React 重渲染）。
 *
 * 改造前：全站十字准星 + 弹性 spring 持续跟随 + 点击脉冲。
 * 改造后：
 * - 只在首页 Hero（`.orbital-hero`）内、且指针落在可交互元素上时才出现；
 * - 离开 Hero 或落在正文/空白处即隐藏，不再有贯穿全站的常驻准星；
 * - 直接通过 DOM ref 在单个 rAF 内更新 GPU `translate3d` / `scale` 与 `opacity`，
 *   指针移动期间零 React 重渲染；
 * - 触摸设备、`prefers-reduced-motion: reduce` 直接不渲染；
 * - 图层 `pointer-events: none` + `aria-hidden`，不影响命中测试与可访问树。
 *
 * 只在 BaseLayout 的展示页分支挂载；组件内的区域判定是第二道保险。
 */

const INTERACTIVE_SELECTOR =
  'a, button, [role="button"], input, textarea, select, [tabindex], [role="tab"], [role="link"], [role="menuitem"], [role="checkbox"], [role="switch"]';

/** 提示环尺寸（比旧外圈 40px 更收敛，只做 hover 提示）。 */
const RING_SIZE = 30;
const RING_HALF = RING_SIZE / 2;

export default function CursorAim() {
  const { isMobile, isCoarsePointer, prefersReducedMotion } = useBreakpoint();
  const aimRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isMobile || isCoarsePointer || prefersReducedMotion) return;
    const scene = document.querySelector<HTMLElement>('.orbital-hero');
    const el = aimRef.current;
    if (!scene || !el) return;

    let rafId: number | null = null;
    const pending = { x: 0, y: 0, visible: false };

    const flush = () => {
      rafId = null;
      const scale = pending.visible ? 1 : 0.84;
      el.style.opacity = pending.visible ? '1' : '0';
      el.style.transform = `translate3d(${pending.x - RING_HALF}px, ${pending.y - RING_HALF}px, 0) scale(${scale})`;
    };

    const handlePointerMove = (event: PointerEvent) => {
      const rect = scene.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;

      const target = event.target as HTMLElement | null;
      const overInteractive =
        inside && !!target?.closest?.(INTERACTIVE_SELECTOR) && scene.contains(target);

      if (!inside && !pending.visible) return;

      pending.x = event.clientX;
      pending.y = event.clientY;
      pending.visible = overInteractive;
      if (rafId == null) rafId = requestAnimationFrame(flush);
    };

    const hide = () => {
      pending.visible = false;
      el.style.opacity = '0';
      if (rafId != null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    document.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('blur', hide);

    return () => {
      document.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('blur', hide);
      if (rafId != null) cancelAnimationFrame(rafId);
    };
  }, [isMobile, isCoarsePointer, prefersReducedMotion]);

  if (isMobile || isCoarsePointer || prefersReducedMotion) return null;

  return (
    <div
      ref={aimRef}
      aria-hidden="true"
      data-cursor-aim="true"
      className="pointer-events-none fixed left-0 top-0 z-30 will-change-transform transition-opacity duration-150 ease-out"
      style={{
        width: RING_SIZE,
        height: RING_SIZE,
        opacity: 0,
        transform: `translate3d(${-RING_SIZE}px, ${-RING_SIZE}px, 0) scale(0.84)`,
      }}
    >
      <span className="block h-full w-full rounded-full border border-[var(--sf-accent-ink)]" />
      <span className="absolute left-1/2 top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--sf-accent-ink)]" />
    </div>
  );
}
