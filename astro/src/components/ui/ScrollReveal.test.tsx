import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';

import ScrollReveal from './ScrollReveal';

/**
 * R1 回归 · ScrollReveal 必须始终 SSR 可见。
 *
 * 缺陷背景：旧实现把 `initial={{ opacity: 0, y: 40 }}` 交给 framer-motion，
 * SSR 首份 HTML 就是 `style="opacity:0;transform:translateY(40px)"`；无 JS /
 * 脚本失败 / 水合延迟时，被包住的标题与返回链接完全透明（R1）。
 *
 * 审查结论：全站 ScrollReveal 都是 `client:visible`，水合发生时就已进入视口，
 * 因此“挂载后元素仍在首屏之下才补挂隐藏”的分支不可达；而浏览器不支持
 * IntersectionObserver 时旧 hook 会直接抛错，也不是注释承诺的“永不隐藏”。
 * 现实现删除该分支与对 IntersectionObserver 的依赖，只保证“任何时刻都不隐藏”。
 *
 * 这些测试只走公开渲染路径，不暴露测试专用 prop / 属性。
 */

/** 元素自身 → body 的可见性链（真实 DOM 计算样式，不是字符串匹配）。 */
interface VisibilityEntry {
  node: string;
  opacity: string;
  visibility: string;
  display: string;
}

function visibilityChain(element: Element): VisibilityEntry[] {
  const chain: VisibilityEntry[] = [];
  let current: Element | null = element;
  while (current) {
    const style = window.getComputedStyle(current);
    chain.push({
      node: current === document.body ? 'body' : current.tagName.toLowerCase(),
      opacity: style.opacity,
      visibility: style.visibility,
      display: style.display,
    });
    if (current === document.body) break;
    current = current.parentElement;
  }
  return chain;
}

function expectVisibleChain(element: Element, label: string) {
  const chain = visibilityChain(element);
  expect(chain.at(-1)?.node, `${label}：祖先链应终止于 body`).toBe('body');
  for (const entry of chain) {
    expect(Number(entry.opacity), `${label}：${entry.node} opacity=${entry.opacity}`).toBeGreaterThan(
      0,
    );
    expect(entry.visibility, `${label}：${entry.node} visibility`).not.toBe('hidden');
    expect(entry.display, `${label}：${entry.node} display`).not.toBe('none');
  }
}

/** 模拟“元素位于首屏之下”：旧实现会据此补挂隐藏。 */
function mockBelowTheFold() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 4000,
    top: 4000,
    left: 0,
    right: 640,
    bottom: 4100,
    width: 640,
    height: 100,
    toJSON: () => ({}),
  } as DOMRect);
}

/** jsdom 未实现 matchMedia；组件通过 `window.matchMedia` 读取，必须定义在 window 上。 */
let originalMatchMedia: typeof window.matchMedia | undefined;

function stubMatchMedia(reducedMotion: boolean) {
  if (!originalMatchMedia) originalMatchMedia = window.matchMedia;
  const impl = ((query: string) =>
    ({
      matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: impl });
}

/** 最小 IntersectionObserver 桩：不影响断言，只让旧 hook 能挂载。 */
class StubIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

describe('ScrollReveal · SSR 首帧可读', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
    stubMatchMedia(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalMatchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    } else {
      Reflect.deleteProperty(window, 'matchMedia');
    }
  });

  it('SSR 输出没有 opacity:0 / 入场位移，内容直接可读', () => {
    const html = renderToStaticMarkup(
      <ScrollReveal direction="up" delay={0.3}>
        <h1>文章标题</h1>
        <p>正文首段</p>
      </ScrollReveal>,
    );

    expect(html).toContain('文章标题');
    expect(html).toContain('正文首段');
    expect(html).not.toMatch(/opacity:\s*0(?:[;\s"]|$)/);
    expect(html).not.toMatch(/translateY\(\s*40px\s*\)/);
    expect(html).not.toMatch(/translateX\(\s*[+-]40px\s*\)/);
  });

  it('客户端首帧同样可见：自身到 body 的整条祖先链 opacity > 0', () => {
    const { container } = render(
      <ScrollReveal className="reveal-probe">
        <h1>文章标题</h1>
      </ScrollReveal>,
    );

    const wrapper = container.firstElementChild;
    expect(wrapper, 'ScrollReveal 应渲染一个包裹元素').not.toBeNull();
    expectVisibleChain(wrapper!, '客户端首帧');
  });

  it('元素位于首屏之下时也不会被隐藏（不可达的 armed 分支已删除）', async () => {
    mockBelowTheFold();

    const { container } = render(
      <ScrollReveal>
        <h1>文章标题</h1>
      </ScrollReveal>,
    );

    // 旧实现会在此刻补挂 0.7s 的隐藏动画；等它走完再断言，
    // 避免“动画还没开始所以看起来可见”的假阴性。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });

    const wrapper = container.firstElementChild;
    expect(wrapper, 'ScrollReveal 应渲染一个包裹元素').not.toBeNull();
    expectVisibleChain(wrapper!, '首屏之下');
  });

  it('IntersectionObserver 不可用时仍正常渲染且保持可见', () => {
    // 老浏览器 / 受限 WebView：构造器不存在。
    vi.stubGlobal('IntersectionObserver', undefined);

    let wrapper: Element | null = null;
    expect(() => {
      wrapper = render(
        <ScrollReveal>
          <h1>文章标题</h1>
        </ScrollReveal>,
      ).container.firstElementChild;
    }).not.toThrow();

    expect(wrapper, '仍应渲染 ScrollReveal 包裹元素').not.toBeNull();
    expectVisibleChain(wrapper!, '无 IntersectionObserver');
  });

  it('prefers-reduced-motion: reduce 时同样不隐藏', () => {
    stubMatchMedia(true);
    mockBelowTheFold();

    const { container } = render(
      <ScrollReveal>
        <h1>文章标题</h1>
      </ScrollReveal>,
    );

    const wrapper = container.firstElementChild;
    expect(wrapper, 'ScrollReveal 应渲染一个包裹元素').not.toBeNull();
    expectVisibleChain(wrapper!, 'reduced-motion');
  });
});
