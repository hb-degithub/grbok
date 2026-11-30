// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodePathnameIteratively, isBlockedImageEndpointPath } from '../lib/blocked-image-path';

describe('middleware · #42 /_image 多层编码封堵', () => {
  it.each([
    '/_image',
    '/_image/',
    '/_image/foo',
    '/_IMAGE',
    '/%5fimage',
    '/%255fimage',
    '/%255fimag%2565',
    '/%255f%2569%256d%2561%2567%2565',
    '/%255fim%2561ge',
    '/%25255fimag%252565',
    '/%2525255fimage',
    '/_im%2561ge',
  ])('拦截 /_image 及其多层编码变体：%s', (path) => {
    expect(isBlockedImageEndpointPath(path)).toBe(true);
  });

  it.each([
    '/',
    '/posts/',
    '/posts/markdown-code-blocks-demo',
    '/tags/%E6%8A%80%E6%9C%AF',
    '/_astro/entry.js',
    '/ghs.png',
    '/robots.txt',
  ])('不误伤正常路由与静态资源：%s', (path) => {
    expect(isBlockedImageEndpointPath(path)).toBe(false);
  });

  it('混合非法 %zz 转义时仍能解出局部合法编码并阻断绕过', () => {
    expect(decodePathnameIteratively('/%255fimag%2565')).toBe('/_image');
    expect(isBlockedImageEndpointPath('/%5fimag%65/%zz')).toBe(true);
  });

  it('src/middleware.ts 接入 isBlockedImageEndpointPath 并返回 no-store 404', () => {
    const src = readFileSync(new URL('../middleware.ts', import.meta.url), 'utf8');
    expect(src).toContain('isBlockedImageEndpointPath(context.url.pathname)');
    expect(src).toContain('status: 404');
    expect(src).toContain("'Cache-Control': 'no-store'");
  });
});
