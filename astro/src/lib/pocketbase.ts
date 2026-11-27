import PocketBase from 'pocketbase';
import { installAdminStepUpHeaders } from './admin-step-up';
import { wrapPocketBaseSend } from './pb-cache';

/**
 * PocketBase 工厂函数
 * 解决 SSR 环境下模块级单例的状态污染问题
 */

const __BUILD_VER = '20260702160418';
const POCKETBASE_URL = import.meta.env.PUBLIC_POCKETBASE_URL || 'http://localhost:8090';

// 文件（图片）URL 基地址：生产可指向独立图片域名（ESA 图片优化加速），
// 缺省回退到 PocketBase API 同源，本地开发零配置。
// 仅 <img> 等被动加载走该域名；API 数据请求始终走 POCKETBASE_URL。
const FILES_BASE_URL = (import.meta.env.PUBLIC_PB_FILES_URL || POCKETBASE_URL).replace(/\/$/, '');

export function getFilesBaseUrl(): string {
  return FILES_BASE_URL;
}

/**
 * 构造 PocketBase 文件下载 URL（collection 名或 id 均可，PB 按名/id 解析）。
 * thumb 仅对白名单尺寸生效，见 pb_migrations/20260912000000_add_image_thumbs_whitelist.pb.js。
 */
export function buildFileUrl(collection: string, recordId: string, filename: string, thumb?: string): string {
  const url = `${FILES_BASE_URL}/api/files/${encodeURIComponent(collection)}/${encodeURIComponent(recordId)}/${encodeURIComponent(filename)}`;
  return thumb ? `${url}?thumb=${encodeURIComponent(thumb)}` : url;
}

export type AllowedImageThumb = '300x300' | '320x0' | '640x0' | '1024x0' | '1600x0';

const PB_THUMBABLE_PATH_RE = /\/api\/files\/(?:media_assets|gallery_items)\/[^/?#]+\/[^/?#]+$/;

/**
 * 若 URL 指向 PocketBase 白名单媒体文件且未指定 thumb，则追加 ?thumb= 参数；
 * 外部图床或已含 thumb 的地址保持不变。
 */
export function withPocketBaseThumb(url: string, thumb: AllowedImageThumb): string {
  if (!url) return url;
  const [withoutHash, hash = ''] = url.split('#');
  const [pathname, query = ''] = withoutHash.split('?');
  if (!PB_THUMBABLE_PATH_RE.test(pathname)) return url;
  const params = new URLSearchParams(query);
  if (params.has('thumb')) return url;
  params.set('thumb', thumb);
  return `${pathname}?${params.toString()}${hash ? `#${hash}` : ''}`;
}

/**
 * 创建新的 PocketBase 实例
 * SSR 环境下每次请求创建新实例，避免状态污染。
 * 浏览器侧同样幂等安装 step-up 头注入器（WeakSet 去重），
 * 防止未来新增组件绕过 getPocketBase 单例导致写请求缺 X-Admin-Step-Up 头。
 */
export function createPocketBase(): PocketBase {
  const instance = new PocketBase(POCKETBASE_URL);
  // 匿名 GET 30s 缓存（SSR 进程级共享 / 浏览器 tab 级），写后自动失效
  wrapPocketBaseSend(instance);
  if (typeof window !== 'undefined') {
    installAdminStepUpHeaders(instance);
  }
  return instance;
}

/**
 * 获取客户端 PocketBase 单例
 * 仅在浏览器环境下使用单例，SSR 环境每次创建新实例
 */
let clientInstance: PocketBase | null = null;

export function getPocketBase(): PocketBase {
  // SSR 环境：每次创建新实例
  if (typeof window === 'undefined') {
    return createPocketBase();
  }

  // 客户端：使用单例
  if (!clientInstance) {
    clientInstance = createPocketBase();
    installAdminStepUpHeaders(clientInstance);
    // 禁用自动取消（Realtime 订阅需要）
    clientInstance.autoCancellation(false);
  }

  return clientInstance;
}

/**
 * @deprecated 使用 getPocketBase() 或 createPocketBase() 替代
 * 保留用于向后兼容
 */
export const pb = typeof window !== 'undefined'
  ? getPocketBase()
  : createPocketBase();

// Build: 20260702155634
// 导出类型
export type { RecordModel, ListResult } from 'pocketbase';
