import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupPostMotion, teardownPostMotion } from '../post-motion';

function mockMatchMedia(reduced: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reduced : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('post-motion · 原生滚动动效（零 GSAP 依赖）', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <header class="post-hero">
        <h1 class="post-title">文章标题</h1>
      </header>
      <div class="post-cover">
        <img src="/cover.jpg" alt="cover" />
      </div>
    `;
    mockMatchMedia(false);
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 800 });
  });

  afterEach(() => {
    teardownPostMotion();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('首帧（header 未滚过顶部）标题保持完全可见 opacity=1 且无缩小', () => {
    const header = document.querySelector<HTMLElement>('.post-hero')!;
    const title = document.querySelector<HTMLElement>('.post-title')!;
    const cover = document.querySelector<HTMLElement>('.post-cover')!;
    const img = document.querySelector<HTMLElement>('.post-cover img')!;

    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ top: 120, height: 264 } as DOMRect);
    vi.spyOn(cover, 'getBoundingClientRect').mockReturnValue({ top: 400, height: 400 } as DOMRect);

    setupPostMotion();

    expect(Number(title.style.opacity)).toBeCloseTo(1, 4);
    expect(title.style.transform).toBe('scale(1.0000)');
    expect(title.style.transformOrigin).toBe('left top');
    expect(img.style.transform).toContain('scale(1.08)');
  });

  it('滚动超过 hero 区间后，标题收敛到最低 opacity=0.25 与 scale=0.96，且清理还原样式', () => {
    const header = document.querySelector<HTMLElement>('.post-hero')!;
    const title = document.querySelector<HTMLElement>('.post-title')!;
    const cover = document.querySelector<HTMLElement>('.post-cover')!;
    const img = document.querySelector<HTMLElement>('.post-cover img')!;

    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ top: -300, height: 264 } as DOMRect);
    vi.spyOn(cover, 'getBoundingClientRect').mockReturnValue({ top: -400, height: 400 } as DOMRect);

    setupPostMotion();

    expect(Number(title.style.opacity)).toBeCloseTo(0.25, 4);
    expect(title.style.transform).toBe('scale(0.9600)');
    expect(img.style.transform).toBe('translate3d(0, 5.000%, 0) scale(1.08)');

    teardownPostMotion();
    expect(title.style.opacity).toBe('');
    expect(title.style.transform).toBe('');
    expect(img.style.transform).toBe('');
  });

  it('prefers-reduced-motion: reduce 时不修改标题或封面样式', () => {
    mockMatchMedia(true);
    const title = document.querySelector<HTMLElement>('.post-title')!;
    const img = document.querySelector<HTMLElement>('.post-cover img')!;

    setupPostMotion();

    expect(title.style.opacity).toBe('');
    expect(title.style.transform).toBe('');
    expect(img.style.transform).toBe('');
  });
});
