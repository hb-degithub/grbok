// 文章页滚动动效（零第三方依赖实现）：标题随滚动淡出缩小、封面轻微视差。
// 通过 astro:page-load / astro:before-swap 适配 ClientRouter 客户端导航，尊重减少动态效果偏好。

let cleanupCurrent: (() => void) | undefined;

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function setupPostMotion(): void {
  cleanupCurrent?.();
  cleanupCurrent = undefined;

  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const header = document.querySelector<HTMLElement>('.post-hero');
  const title = document.querySelector<HTMLElement>('.post-title');
  const coverContainer = document.querySelector<HTMLElement>('.post-cover');
  const coverImg = document.querySelector<HTMLElement>('.post-cover img');

  if ((!header || !title) && (!coverContainer || !coverImg)) return;

  if (title) {
    title.style.transformOrigin = 'left top';
  }

  let rafId = 0;
  let ticking = false;

  const update = (): void => {
    ticking = false;
    const vh = window.innerHeight || 1;

    if (header && title) {
      const rect = header.getBoundingClientRect();
      // 等价于原 ScrollTrigger start: 'top top+=96', end: 'bottom top+=160'
      const totalDistance = Math.max(1, rect.height - (160 - 96));
      const travelled = 96 - rect.top;
      const progress = clamp01(travelled / totalDistance);
      const opacity = 1 - progress * (1 - 0.25);
      const scale = 1 - progress * (1 - 0.96);
      title.style.opacity = opacity.toFixed(4);
      title.style.transform = `scale(${scale.toFixed(4)})`;
    }

    if (coverContainer && coverImg) {
      const rect = coverContainer.getBoundingClientRect();
      // 等价于原 ScrollTrigger start: 'top bottom', end: 'bottom top', yPercent: -5 -> 5, scale: 1.08
      const totalDistance = Math.max(1, vh + rect.height);
      const progress = clamp01((vh - rect.top) / totalDistance);
      const yPercent = -5 + progress * 10;
      coverImg.style.transform = `translate3d(0, ${yPercent.toFixed(3)}%, 0) scale(1.08)`;
    }
  };

  const scheduleUpdate = (): void => {
    if (ticking) return;
    ticking = true;
    rafId = window.requestAnimationFrame(update);
  };

  update();
  window.addEventListener('scroll', scheduleUpdate, { passive: true });
  window.addEventListener('resize', scheduleUpdate, { passive: true });

  cleanupCurrent = (): void => {
    if (rafId) window.cancelAnimationFrame(rafId);
    window.removeEventListener('scroll', scheduleUpdate);
    window.removeEventListener('resize', scheduleUpdate);
    if (title) {
      title.style.opacity = '';
      title.style.transform = '';
      title.style.transformOrigin = '';
    }
    if (coverImg) {
      coverImg.style.transform = '';
    }
  };
}

export function teardownPostMotion(): void {
  cleanupCurrent?.();
  cleanupCurrent = undefined;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  setupPostMotion();
  document.addEventListener('astro:page-load', setupPostMotion);
  document.addEventListener('astro:before-swap', teardownPostMotion);
}
