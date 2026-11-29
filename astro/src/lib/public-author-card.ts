/**
 * 公开作者名片数据层（B16，计划 §16）。
 *
 * 背景：详情页旧实现为了显示作者，在拿到文章后**串行**再请求一次
 * `/api/public/authors/:id`；PocketBase 抖动时正文要陪着多等最多 3s。
 * B16 把「作者名片」收敛成纯展示数据：
 *
 *   1. 白名单：无论上游返回什么（email / role / level / id …），结果只保留
 *      `name`、`avatar` 两个键（`PUBLIC_AUTHOR_CARD_FIELDS`）；
 *   2. 空头像归一为 `''`，组件据此渲染固定尺寸占位（h-6），不产生 CLS；
 *   3. 失败 / 超时 / 404 / 脏数据一律返回 `null`，绝不抛错——作者名片是装饰，
 *      不能影响正文；
 *   4. 头像相对路径只在浏览器侧按 PocketBase 基地址补全；SSR 侧返回空串，
 *      避免服务端回环地址（127.0.0.1:8090）与浏览器公开地址不一致造成水合差异。
 *
 * 本模块被客户端岛屿 import，不能使用 node: 内置模块。
 */

import { pbBaseUrl } from './pb-base-url';

/** 可公开的作者名片字段白名单（顺序即契约，测试按它校验返回键）。 */
export const PUBLIC_AUTHOR_CARD_FIELDS = ['name', 'avatar'] as const;

export type PublicAuthorCardField = (typeof PUBLIC_AUTHOR_CARD_FIELDS)[number];

export interface PublicAuthorCard {
  name: string;
  avatar: string;
}

/** 名字上限：名片名字槽固定 5.5rem，超长文本只会被裁掉，但不应进入 DOM。 */
export const PUBLIC_AUTHOR_CARD_NAME_MAX = 60;

/** PocketBase 记录 id 的保守白名单（防止把任意路径拼进 URL）。 */
const AUTHOR_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const AUTHOR_ID_MIN_LENGTH = 6;
const AUTHOR_ID_MAX_LENGTH = 32;

/** 名片是装饰：超时后直接放弃，绝不能拖住调用方。 */
export const PUBLIC_AUTHOR_CARD_TIMEOUT_MS = 2000;

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 把任意上游数据收敛成可公开的名片；没有可展示名字时返回 `null`。
 *
 * - `name` 去掉首尾空白并裁剪到 60 字符；
 * - `avatar` 缺失 / 空串 / 纯空白 / 非字符串统一归一为 `''`；
 * - 只输出 `name` / `avatar` 两个键，其余字段（email/role/level/id …）全部丢弃。
 */
export function normalizePublicAuthorCard(input: unknown): PublicAuthorCard | null {
  if (typeof input !== 'object' || input === null) return null;
  const source = input as Record<string, unknown>;

  const name = cleanText(source.name).slice(0, PUBLIC_AUTHOR_CARD_NAME_MAX);
  if (!name) return null;

  return {
    name,
    avatar: cleanText(source.avatar),
  };
}

/** 只接受长度 6–32 的 PocketBase 风格 id；非法 id 不发起任何请求。 */
function normalizeAuthorId(authorId: unknown): string {
  const id = cleanText(authorId);
  if (id.length < AUTHOR_ID_MIN_LENGTH || id.length > AUTHOR_ID_MAX_LENGTH) return '';
  return AUTHOR_ID_PATTERN.test(id) ? id : '';
}

export interface FetchPublicAuthorCardOptions {
  /** PocketBase 基地址；缺省用 pbBaseUrl()（浏览器=公开地址，SSR=回环地址）。 */
  baseUrl?: string;
  /** 超时毫秒数；缺省 2000ms。 */
  timeoutMs?: number;
}

/**
 * 取一次公开作者名片。任何失败（非 2xx、网络错误、超时、脏 JSON）都返回 `null`。
 *
 * 只给「水合后补取」用：SSR 首屏由 `pb_hooks/public_author.pb.js` 在 posts 响应里
 * 合并 `expand.author` 提供，页面不再 await 第二次请求。
 */
export async function fetchPublicAuthorCard(
  authorId: unknown,
  options: FetchPublicAuthorCardOptions = {},
): Promise<PublicAuthorCard | null> {
  const id = normalizeAuthorId(authorId);
  if (!id) return null;

  const baseUrl = trimTrailingSlashes(options.baseUrl ?? pbBaseUrl());
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : PUBLIC_AUTHOR_CARD_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${baseUrl}/api/public/authors/${encodeURIComponent(id)}`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response || !response.ok) return null;
    return normalizePublicAuthorCard(await response.json());
  } catch {
    // 404 / 500 / 网络错误 / 超时中断：作者名片缺失不影响正文，静默返回 null。
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface ResolveAuthorAvatarOptions {
  /** 是否按浏览器语义解析相对路径；缺省看当前是否真的有 window。 */
  browser?: boolean;
  /** PocketBase 基地址；缺省用 pbBaseUrl()。 */
  baseUrl?: string;
}

/** 已带协议（https:/data:…）或协议相对（//cdn/…）的地址两端一致，原样使用。 */
const ABSOLUTE_AVATAR_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * 解析作者头像地址。
 *
 * - 空头像 → `''`（组件渲染首字母占位，尺寸固定）；
 * - 绝对地址 / data URL → 原样返回（SSR 与浏览器一致，不会水合不一致）；
 * - PB 相对路径 → 仅浏览器侧按基地址补全；SSR 侧返回 `''`，交给水合后的客户端补全。
 */
export function resolveAuthorAvatarUrl(
  avatar: string | null | undefined,
  options: ResolveAuthorAvatarOptions = {},
): string {
  const value = cleanText(avatar);
  if (!value) return '';
  if (ABSOLUTE_AVATAR_URL.test(value)) return value;

  const browser = typeof options.browser === 'boolean' ? options.browser : typeof window !== 'undefined';
  if (!browser) return '';

  const baseUrl = trimTrailingSlashes(options.baseUrl ?? pbBaseUrl());
  return `${baseUrl}/${value.replace(/^\/+/, '')}`;
}
