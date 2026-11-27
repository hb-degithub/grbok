import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(import.meta.dirname, '..');

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

describe('UI 令牌 · 字号、层级与正文排版', () => {
  const globalCss = fs.readFileSync(path.join(SRC_ROOT, 'styles/global.css'), 'utf8');

  it('global.css 定义了字号与层级令牌，且 .prose 行高与标题换行已收口', () => {
    expect(globalCss).toContain('--text-caption: 0.75rem;');
    expect(globalCss).toContain('--text-label: 0.8125rem;');
    expect(globalCss).toContain('--leading-prose: 1.8;');

    for (const zToken of [
      '--z-cursor: 30;',
      '--z-nav: 50;',
      '--z-progress: 60;',
      '--z-skip: 70;',
      '--z-modal: 80;',
      '--z-search: 90;',
      '--z-dialog: 100;',
      '--z-toast: 200;',
      '--z-debug: 210;',
    ]) {
      expect(globalCss, `缺少层级令牌 ${zToken}`).toContain(zToken);
    }

    expect(globalCss).toMatch(/\.prose\s*\{[\s\S]*?line-height:\s*var\(--leading-prose\);/);
    expect(globalCss).toMatch(/\.prose h1,\s*\.prose h2,\s*\.prose h3,\s*\.prose h4\s*\{[\s\S]*?text-wrap:\s*balance;/);
    expect(globalCss).toMatch(/\.prose p\s*\{[\s\S]*?text-wrap:\s*pretty;/);
  });

  it('全站源码不再使用小于 12px 的任意字号（text-[8/9/10/11px]）', () => {
    const files = walkFiles(SRC_ROOT, ['.tsx', '.astro', '.jsx']);
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\btext-\[(?:8|9|10|11)px\]/.test(content)) {
        offenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('Globe3D.module.css 不再包含小于 12px 的字体声明', () => {
    const globeCss = fs.readFileSync(path.join(SRC_ROOT, 'components/stats/Globe3D.module.css'), 'utf8');
    expect(globeCss).not.toMatch(/font-size:\s*(?:8|9|10|11)(?:\.\d+)?px/);
  });

  it('全站不再出现任意魔法值 z-[9999]', () => {
    const files = walkFiles(SRC_ROOT, ['.tsx', '.astro', '.css']);
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('z-[9999]')) {
        offenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
