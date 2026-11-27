import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withPocketBaseThumb } from '../pocketbase';

const SRC = path.resolve(import.meta.dirname, '../..');

describe('withPocketBaseThumb', () => {
  it('对 PocketBase media_assets / gallery_items 文件 URL 追加白名单 thumb 参数', () => {
    expect(
      withPocketBaseThumb('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp', '320x0'),
    ).toBe('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=320x0');

    expect(
      withPocketBaseThumb('/api/files/gallery_items/rec456/photo.jpg?token=abc', '300x300'),
    ).toBe('/api/files/gallery_items/rec456/photo.jpg?token=abc&thumb=300x300');
  });

  it('已有 thumb 参数或非 PB 媒体 URL 保持原样', () => {
    expect(
      withPocketBaseThumb('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=640x0', '320x0'),
    ).toBe('https://img.hlydwz.com/api/files/media_assets/rec123/cover.webp?thumb=640x0');

    expect(
      withPocketBaseThumb('https://cdn.example.com/cover.png', '320x0'),
    ).toBe('https://cdn.example.com/cover.png');

    expect(withPocketBaseThumb('', '320x0')).toBe('');
  });
});

describe('前台图片固有尺寸与 decoding 契约', () => {
  it('PostCard / FriendLinksGrid / Footer 图片均声明 width、height 与 decoding="async"', () => {
    const postCard = fs.readFileSync(path.join(SRC, 'components/posts/PostCard.tsx'), 'utf8');
    expect(postCard).toContain('withPocketBaseThumb(post.cover');
    expect(postCard).toContain('width={112}');
    expect(postCard).toContain('height={80}');
    expect(postCard).toContain('decoding="async"');

    const links = fs.readFileSync(path.join(SRC, 'components/links/FriendLinksGrid.tsx'), 'utf8');
    expect(links).toContain('width={40}');
    expect(links).toContain('height={40}');
    expect(links).toContain('decoding="async"');

    const footer = fs.readFileSync(path.join(SRC, 'components/layout/Footer.astro'), 'utf8');
    expect(footer).toContain('width="16"');
    expect(footer).toContain('height="16"');
    expect(footer).toContain('alt=""');
  });
});
