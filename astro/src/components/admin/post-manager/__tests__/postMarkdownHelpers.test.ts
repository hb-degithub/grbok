import { describe, expect, it } from 'vitest';
import {
  buildMarkdownInsertion,
  clampIndex,
  draftHasSubstance,
  imageAltFromUrl,
} from '../postMarkdownHelpers';

describe('postMarkdownHelpers', () => {
  it('clamps non-finite and out-of-range indices safely', () => {
    expect(clampIndex(Number.NaN, 10)).toBe(10);
    expect(clampIndex(-5, 10)).toBe(0);
    expect(clampIndex(20, 10)).toBe(10);
    expect(clampIndex(4, 10)).toBe(4);
  });

  it('builds bold/link/heading/codeBlock insertions preserving selection', () => {
    const bold = buildMarkdownInsertion('bold', 'hello world', { start: 0, end: 5 }, { language: 'ts', headingLevel: 2 });
    expect(bold?.text).toBe('**hello**');
    expect(bold?.selection).toEqual({ start: 2, end: 7 });

    const heading = buildMarkdownInsertion('heading', 'foo\nbar baz', { start: 6, end: 8 }, { language: 'text', headingLevel: 3 });
    expect(heading?.start).toBe(4);
    expect(heading?.end).toBe(11);
    expect(heading?.text).toBe('### bar baz');

    const code = buildMarkdownInsertion('codeBlock', 'intro', { start: 5, end: 5 }, { language: 'bash', headingLevel: 2 });
    expect(code?.text).toBe('\n\n```bash\n\n```');
  });

  it('extracts decoded filename without extension as image alt fallback', () => {
    expect(imageAltFromUrl('https://img.example.com/a/%E6%B5%8B%E8%AF%95.png?thumb=1024x0')).toBe('测试');
    expect(imageAltFromUrl('')).toBe('图片');
  });

  it('detects whether a draft has substantive content', () => {
    expect(
      draftHasSubstance({ title: '', slug: '', excerpt: '', content: '', cover: '', status: 'draft' }),
    ).toBe(false);
    expect(
      draftHasSubstance({ title: 'Hi', slug: '', excerpt: '', content: '', cover: '', status: 'draft' }),
    ).toBe(true);
    expect(
      draftHasSubstance({ title: '', slug: '', excerpt: '', content: '', cover: '', status: 'published' }),
    ).toBe(true);
  });
});
