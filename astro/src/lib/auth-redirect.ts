/**
 * R5 · 登录回跳（post-login redirect）纯函数。
 *
 * 背景：文章页的「点赞/收藏/评论/回复」入口过去硬编码 `/login`，读者登录后
 * 被送回首页，评论/点赞流程中断；而任何 `?redirect=` 参数一旦被直接信任，
 * 就是教科书的开放重定向（`https://evil.com`、`//evil.com`、`/\evil.com`、
 * `javascript:`、`/login?redirect=...` 循环）。
 *
 * 因此回跳地址只允许**站内相对路径**，判定集中在两个纯函数里：
 *   - buildLoginRedirectUrl(currentLocation, targetHash?)
 *       生成 `/login?redirect=<encoded>`；非法/危险位置回退裸 `/login`。
 *   - resolveSafePostLoginRedirect(rawRedirect, role)
 *       登录成功后决定落点；非法值一律回退默认落点 `/`。
 *   - readLoginRedirectParam(location)
 *       PasswordLoginForm / MagicLinkForm 共用的同一份参数解析。
 *
 * 边界（与 R5 验收一致）：
 * 1. 只接受单个 `/` 开头的相对路径，拒绝 `//`、反斜杠、协议头（含 `http:` /
 *    `javascript:` / `data:`）——这些由浏览器解释成外站或脚本；
 * 2. 拒绝 `/login`、`/register` 作为回跳终点，避免「登录页 → 登录页」死循环；
 * 3. 保留合法 query（`?page=2`），但丢掉 `redirect`/`next` 等可嵌套参数；
 * 4. 锚点只接受受控白名单（`#comments`、`#post-actions`），其余丢弃；
 * 5. 管理员/作者角色仍然回 `/admin`（TOTP/二次认证在表单里先完成），
 *    redirect 参数不能改变这条既有路径。
 *
 * 注意：这里绝不发起导航、不读取 authStore、不写 cookie；组件只消费返回值。
 */

/** 默认登录后落点（读者、无合法 redirect 时）。 */
export const DEFAULT_POST_LOGIN_PATH = '/';

/** 登录页路径：回跳参数挂在这里。 */
export const LOGIN_PATH = '/login';

/** 管理员/作者登录后的落点（既有行为，不得被 redirect 改写）。 */
export const ADMIN_LANDING_PATH = '/admin';

/** 角色集合与既有 PasswordLoginForm/MagicLinkForm 保持一致。 */
export const ADMIN_ROLES = ['author', 'admin', 'super_admin'] as const;

/**
 * 受控锚点白名单。
 *
 * 文章页只有这两处稳定锚点：互动条（点赞/收藏）与评论区（评论/回复）。
 * 任意 hash 不能进回跳地址——否则登录页会变成任意外站/任意片段的跳板。
 */
export const SAFE_REDIRECT_HASHES = ['comments', 'post-actions'] as const;

/** 不能作为登录后终点的路径：会形成认证循环。 */
const AUTH_LOOP_PATHS = ['/login', '/register'] as const;

/** query 中不能透传的参数：它们本身就是另一层回跳。 */
const DROPPED_QUERY_KEYS = new Set(['redirect', 'next', 'return', 'return_to', 'returnto']);

/** 仅用于把相对路径解析成可校验的 URL；真实地址永远不会带这个主机。 */
const INTERNAL_ORIGIN = 'https://internal.invalid';

/** 控制字符：出现在路径里会让 URL 解析产生歧义（换行注入等）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Location 的宽松形态：浏览器 `window.location`、字符串、或测试替身。 */
export type RedirectLocation =
  | string
  | {
      pathname?: unknown;
      search?: unknown;
      hash?: unknown;
      href?: unknown;
    }
  | null
  | undefined;

interface InternalTarget {
  pathname: string;
  search: string;
  hash: string;
}

function isAdminRole(role: unknown): boolean {
  return typeof role === 'string' && (ADMIN_ROLES as readonly string[]).includes(role);
}

/**
 * 把各种 Location 形态收敛成一个可解析的字符串。
 *
 * 优先 `pathname`（永远不携带主机），其次 `href`；两者都没有时返回 null。
 * 该函数对缺字段的测试替身（例如 `{ href: '/login' }`）是安全的。
 */
function toRawString(location: RedirectLocation): string | null {
  if (typeof location === 'string') return location;
  if (!location || typeof location !== 'object') return null;

  const { pathname, search, hash, href } = location;
  // 优先 pathname（永远不携带主机），其次 href。
  if (typeof pathname === 'string' && pathname) {
    return `${pathname}${typeof search === 'string' ? search : ''}${typeof hash === 'string' ? hash : ''}`;
  }
  if (typeof href === 'string' && href) return href;
  // 测试替身可能只给 search/hash（没有 pathname/href）：按站内根路径解释。
  if (typeof search === 'string' || typeof hash === 'string') {
    return `/${typeof search === 'string' ? search : ''}${typeof hash === 'string' ? hash : ''}`;
  }
  return null;
}

/** 丢弃嵌套回跳参数，其余 query 原样保留（顺序与编码由 URLSearchParams 规范化）。 */
function sanitizeSearch(search: string): string {
  if (!search || search === '?') return '';
  const source = new URLSearchParams(search);
  const safe = new URLSearchParams();
  source.forEach((value, key) => {
    if (DROPPED_QUERY_KEYS.has(key.toLowerCase())) return;
    safe.append(key, value);
  });
  const serialized = safe.toString();
  return serialized ? `?${serialized}` : '';
}

/** `/login`、`/login/`、`/register` 等认证入口不能作为回跳终点。 */
function isAuthLoopPath(pathname: string): boolean {
  if (!pathname) return true;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const lower = normalized.toLowerCase();
  return (AUTH_LOOP_PATHS as readonly string[]).includes(lower);
}

/**
 * 编码一次后再校验：`/%2F%2Fevil.com`、`/%6Cogin` 这类值经浏览器解码后会变成
 * `///evil.com` / `/login`，所以「原始形态安全」不等于「导航后安全」。
 * 解码失败（非法百分号转义）时保持原样——它无法伪造协议相对地址。
 */
function decodedPathKind(pathname: string): { pathname: string; unsafe: boolean } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { pathname, unsafe: false };
  }
  const unsafe = decoded.startsWith('//') || decoded.includes('\\');
  return { pathname: decoded, unsafe };
}

/** 把任意 Location 解析为站内相对路径；不安全 / 无法解析时返回 null。 */
function parseInternalTarget(
  location: RedirectLocation,
  options: { allowAbsolute: boolean } = { allowAbsolute: false },
): InternalTarget | null {
  const raw = toRawString(location);
  if (raw === null) return null;

  const value = raw.trim();
  if (!value || CONTROL_CHARS.test(value)) return null;

  let pathname: string;
  let search: string;
  let hash: string;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  if (schemeMatch) {
    // `redirect` 参数只允许站内相对路径：带任何协议头（http:/javascript:/data:）
    // 的原始值直接判非法，即使它的 path 看起来像站内地址。
    if (!options.allowAbsolute) return null;
    // 浏览器 location 是绝对地址：只取 path/search/hash，
    // 外部主机的来源信息绝不会进入回跳地址。
    const protocol = schemeMatch[1].toLowerCase();
    if (protocol !== 'http' && protocol !== 'https') return null;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    pathname = url.pathname;
    search = url.search;
    hash = url.hash;
  } else {
    if (!value.startsWith('/')) return null;
    // 协议相对地址（//host/path）与反斜杠（/\host 被部分浏览器当成 //host）直接拒绝。
    if (value.startsWith('//') || value.includes('\\')) return null;

    const hashIndex = value.indexOf('#');
    const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
    hash = hashIndex === -1 ? '' : value.slice(hashIndex);

    const queryIndex = withoutHash.indexOf('?');
    pathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
    search = queryIndex === -1 ? '' : withoutHash.slice(queryIndex);
  }

  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) return null;
  if (CONTROL_CHARS.test(pathname) || CONTROL_CHARS.test(search) || CONTROL_CHARS.test(hash)) return null;

  const decoded = decodedPathKind(pathname);
  if (decoded.unsafe) return null;

  return { pathname, search: sanitizeSearch(search), hash };
}

/** 锚点只接受白名单；大小写与大写 `#` 都规范化。 */
function normalizeHash(hash: unknown): string {
  if (typeof hash !== 'string') return '';
  const name = hash.trim().replace(/^#+/, '').toLowerCase();
  if (!name) return '';
  return (SAFE_REDIRECT_HASHES as readonly string[]).includes(name) ? `#${name}` : '';
}

/**
 * 生成登录入口链接：`/login?redirect=<encoded 站内路径#受控锚点>`。
 *
 * - 当前位置是 `/login`、`/register`、协议相对、反斜杠或非 http(s) 协议时，
 *   返回裸 `/login`（绝不嵌套回跳参数）；
 * - `targetHash` 只接受白名单锚点，非法值静默丢弃；
 * - 返回值始终以单个 `/` 开头，可直接放进 `href`。
 */
export function buildLoginRedirectUrl(
  currentLocation: RedirectLocation,
  targetHash?: string,
): string {
  const target = parseInternalTarget(currentLocation, { allowAbsolute: true });
  if (!target) return LOGIN_PATH;

  const decoded = decodedPathKind(target.pathname);
  if (isAuthLoopPath(target.pathname) || isAuthLoopPath(decoded.pathname)) return LOGIN_PATH;

  const path = `${target.pathname}${target.search}${normalizeHash(targetHash)}`;
  return `${LOGIN_PATH}?redirect=${encodeURIComponent(path)}`;
}

/**
 * 登录成功后解析最终落点。
 *
 * - 管理员/作者：始终 `/admin`（此时 TOTP/二次认证已在表单里完成，
 *   redirect 参数不得改变后台落点）；
 * - 读者：有合法站内 `redirect` 时回到该地址（含合法 query 与受控锚点），
 *   否则默认 `/`；
 * - 任何非法输入（外站、协议相对、反斜杠、javascript:、`/login`、
 *   `/register`、空值、非字符串）一律回退 `/`。
 */
export function resolveSafePostLoginRedirect(rawRedirect: unknown, role: unknown): string {
  if (isAdminRole(role)) return ADMIN_LANDING_PATH;

  if (typeof rawRedirect !== 'string') return DEFAULT_POST_LOGIN_PATH;
  const target = parseInternalTarget(rawRedirect, { allowAbsolute: false });
  if (!target) return DEFAULT_POST_LOGIN_PATH;

  const decoded = decodedPathKind(target.pathname);
  if (isAuthLoopPath(target.pathname) || isAuthLoopPath(decoded.pathname)) {
    return DEFAULT_POST_LOGIN_PATH;
  }

  const fallbackHash = normalizeHash(target.hash);
  return `${target.pathname}${target.search}${fallbackHash}` || DEFAULT_POST_LOGIN_PATH;
}

/**
 * 从登录页地址读取 `redirect` 参数（PasswordLoginForm / MagicLinkForm 共用）。
 *
 * 返回值是**未信任的原始值**：调用方必须再交给
 * `resolveSafePostLoginRedirect(raw, role)` 校验，绝不可直接导航。
 * 缺字段的测试替身、空值、无法解析的地址都安全返回空串。
 */
export function readLoginRedirectParam(location: RedirectLocation): string {
  const raw = toRawString(location);
  if (raw === null) return '';

  const value = raw.trim();
  if (!value) return '';

  let search: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    try {
      search = new URL(value).search;
    } catch {
      return '';
    }
  } else {
    const hashIndex = value.indexOf('#');
    const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
    const queryIndex = withoutHash.indexOf('?');
    search = queryIndex === -1 ? '' : withoutHash.slice(queryIndex);
  }

  if (!search) return '';
  return new URLSearchParams(search).get('redirect') ?? '';
}
