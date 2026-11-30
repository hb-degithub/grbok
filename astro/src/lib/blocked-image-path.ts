/**
 * 迭代 URL 解码路径（最多 maxRounds 轮，收敛即停），用于抵御代理单层解码与
 * 应用层二次/多层解码之间的层数错配（安全复测 #42）。
 */
export function decodePathnameIteratively(pathname: string, maxRounds = 5): string {
  let current = pathname;
  for (let i = 0; i < maxRounds; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      // 存在非法百分号序列时退化为逐段解码，确保无法借混合非法转义绕过
      next = current.replace(/%[0-9a-fA-F]{2}/g, (seq) => {
        try {
          return decodeURIComponent(seq);
        } catch {
          return seq;
        }
      });
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * 判定请求路径是否指向 Astro 内置 `/_image` 端点（含任意多层/局部 URL 编码变体）。
 * 前端图片均使用 PocketBase 缩略图，应用层彻底关闭 `/_image` 防止任意公开文件透传或边缘缓存放大。
 */
export function isBlockedImageEndpointPath(pathname: string): boolean {
  const decoded = decodePathnameIteratively(pathname).toLowerCase();
  return decoded === '/_image' || decoded.startsWith('/_image/');
}
