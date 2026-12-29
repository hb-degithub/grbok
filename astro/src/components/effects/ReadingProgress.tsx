import React, { useEffect, useRef } from 'react';

export default function ReadingProgress() {
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let raf = 0;
    const sync = () => {
      raf = 0;
      const bar = barRef.current;
      if (!bar) return;
      const st = document.documentElement.scrollTop || document.body.scrollTop;
      const sh = document.documentElement.scrollHeight - document.documentElement.clientHeight;
      const ratio = sh > 0 ? Math.min(Math.max(st / sh, 0), 1) : 0;
      // 仅更新 GPU 合成属性 transform: scaleX，避免滚动帧触发 React 重渲染与布局重排
      bar.style.transform = `scaleX(${ratio})`;
    };

    const handler = () => {
      if (raf) return;
      raf = requestAnimationFrame(sync);
    };

    sync();
    window.addEventListener('scroll', handler, { passive: true });
    window.addEventListener('resize', handler, { passive: true });
    return () => {
      window.removeEventListener('scroll', handler);
      window.removeEventListener('resize', handler);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    // 细线轨道 + 纯色强调色填充：GPU scaleX 驱动，去掉旧版 width 重排与发光圆点/内联阴影。
    <div
      className="fixed top-0 left-0 z-[var(--z-progress)] h-0.5 w-full bg-[var(--sf-line-soft)] pointer-events-none"
      aria-hidden="true"
    >
      <div
        ref={barRef}
        className="orbital-reading-bar h-full w-full origin-left bg-[var(--sf-accent)] will-change-transform"
        style={{ transform: 'scaleX(0)' }}
      />
    </div>
  );
}
