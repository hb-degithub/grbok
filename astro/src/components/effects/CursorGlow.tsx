import { useEffect, useRef } from 'react';
import useBreakpoint from '../../hooks/useBreakpoint';

interface CursorGlowProps {
  size?: number;
  color?: string;
  className?: string;
}

const LERP_FACTOR = 0.18;
const SETTLE_THRESHOLD = 0.4;

/**
 * 展示页 Hero 的环境光斑。
 *
 * 改造前：全站常驻 `mousemove` + 固定层跟随，任何页面都在持续重绘。
 * 改造后（轻场景 + 零 React 重渲染）：
 * - 只在首页 Hero 区域（`.orbital-hero`）内响应指针，离开 Hero 立即隐藏；
 * - 没有 Hero 的页面（内页/后台）不注册任何监听；
 * - 触摸设备、`prefers-reduced-motion: reduce` 直接不渲染；
 * - 直接通过 DOM ref + 指数阻尼插值更新 `translate3d` / `opacity`，静止后自动停帧，
 *   指针移动期间零 React 重渲染、零布局重排；
 * - 图层 `pointer-events: none` 且 `aria-hidden`，不参与交互与可访问树。
 *
 * 只在 BaseLayout 的展示页分支挂载；组件内的区域判定是第二道保险。
 */
export default function CursorGlow({
  size = 240,
  color = 'var(--sf-glow)',
  className = '',
}: CursorGlowProps) {
  const { isMobile, isCoarsePointer, prefersReducedMotion } = useBreakpoint();
  const glowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isMobile || isCoarsePointer || prefersReducedMotion) return;
    const scene = document.querySelector<HTMLElement>('.orbital-hero');
    const el = glowRef.current;
    if (!scene || !el) return;

    let rafId: number | null = null;
    let visible = false;
    let initialized = false;
    let currentX = 0;
    let currentY = 0;
    let targetX = 0;
    let targetY = 0;
    const half = size / 2;

    const applyTransform = (x: number, y: number) => {
      el.style.transform = `translate3d(${x - half}px, ${y - half}px, 0)`;
    };

    const tick = () => {
      rafId = null;
      const dx = targetX - currentX;
      const dy = targetY - currentY;

      if (Math.abs(dx) <= SETTLE_THRESHOLD && Math.abs(dy) <= SETTLE_THRESHOLD) {
        currentX = targetX;
        currentY = targetY;
        applyTransform(currentX, currentY);
        return;
      }

      currentX += dx * LERP_FACTOR;
      currentY += dy * LERP_FACTOR;
      applyTransform(currentX, currentY);

      if (visible) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const rect = scene.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;

      if (!inside) {
        if (visible) {
          visible = false;
          el.style.opacity = '0';
          if (rafId != null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
        }
        return;
      }

      targetX = event.clientX;
      targetY = event.clientY;

      if (!initialized || !visible) {
        // 首次进入 Hero 直接吸附到指针位置，避免光斑从左上角飞入
        initialized = true;
        currentX = targetX;
        currentY = targetY;
        applyTransform(currentX, currentY);
      }

      if (!visible) {
        visible = true;
        el.style.opacity = '0.85';
      }

      if (rafId == null) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const hide = () => {
      visible = false;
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
  }, [isMobile, isCoarsePointer, prefersReducedMotion, size]);

  if (isMobile || isCoarsePointer || prefersReducedMotion) return null;

  return (
    <div
      ref={glowRef}
      aria-hidden="true"
      data-cursor-glow="true"
      className={`pointer-events-none fixed left-0 top-0 z-30 will-change-transform transition-opacity duration-200 ease-out ${className}`}
      style={{
        width: size,
        height: size,
        opacity: 0,
        transform: `translate3d(${-size}px, ${-size}px, 0)`,
        background: `radial-gradient(circle, ${color}, transparent 70%)`,
      }}
    />
  );
}
