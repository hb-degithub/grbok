import type PocketBase from 'pocketbase';
import { getBrowserFingerprint } from './security';
import { isAdminRecoveryHeaderPath } from './admin-recovery-header';

const STEP_UP_KEY = 'blog.admin.step-up.v1';
const CLIENT_SESSION_KEY = 'blog.admin.client-session.v1';
const RECOVERY_CODE_KEY = 'blog.admin.recovery-code.v1';
const installedClients = new WeakSet<PocketBase>();

type StoredStepUp = { credential: string; expiresAt: string };

function hasSessionStorage(): boolean {
  try { return typeof window !== 'undefined' && !!window.sessionStorage; } catch { return false; }
}

function authRecordId(record: unknown): string {
  if (!record || typeof record !== 'object' || !('id' in record)) return '';
  const value = (record as { id?: unknown }).id;
  return typeof value === 'string' ? value : '';
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  bytes.forEach((value) => { binary += String.fromCharCode(value); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function getAdminClientSession(): string {
  if (!hasSessionStorage()) return '';
  let value = sessionStorage.getItem(CLIENT_SESSION_KEY);
  if (!value) {
    value = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    sessionStorage.setItem(CLIENT_SESSION_KEY, value);
  }
  return value;
}

export function saveAdminStepUp(credential: string, expiresAt: string): void {
  if (!hasSessionStorage()) return;
  sessionStorage.setItem(STEP_UP_KEY, JSON.stringify({ credential, expiresAt } satisfies StoredStepUp));
}

export function readAdminStepUp(): StoredStepUp | null {
  if (!hasSessionStorage()) return null;
  try {
    const parsed = JSON.parse(sessionStorage.getItem(STEP_UP_KEY) || '{}') as Partial<StoredStepUp>;
    if (!parsed.credential || !parsed.expiresAt || Date.parse(parsed.expiresAt) <= Date.now()) {
      sessionStorage.removeItem(STEP_UP_KEY);
      return null;
    }
    return { credential: parsed.credential, expiresAt: parsed.expiresAt };
  } catch {
    sessionStorage.removeItem(STEP_UP_KEY);
    return null;
  }
}

export function clearAdminStepUp(options: { includeClientSession?: boolean } = {}): void {
  if (!hasSessionStorage()) return;
  sessionStorage.removeItem(STEP_UP_KEY);
  if (options.includeClientSession) {
    sessionStorage.removeItem(CLIENT_SESSION_KEY);
    sessionStorage.removeItem(RECOVERY_CODE_KEY);
  }
}

export function saveAdminRecoveryCode(code: string): void {
  if (!hasSessionStorage()) return;
  const value = code.trim();
  if (value) sessionStorage.setItem(RECOVERY_CODE_KEY, value);
  else sessionStorage.removeItem(RECOVERY_CODE_KEY);
}

export function clearAdminRecoveryCode(): void {
  if (hasSessionStorage()) sessionStorage.removeItem(RECOVERY_CODE_KEY);
}

export function installAdminStepUpHeaders(pb: PocketBase): void {
  if (installedClients.has(pb)) return;
  installedClients.add(pb);
  const originalBeforeSend = pb.beforeSend;
  const apiOrigin = new URL(pb.baseUrl).origin;
  let activeUserId = authRecordId(pb.authStore.record);

  pb.authStore.onChange((token, record) => {
    const nextUserId = authRecordId(record);
    if (!token || !nextUserId || nextUserId !== activeUserId) clearAdminStepUp({ includeClientSession: true });
    activeUserId = nextUserId;
  }, false);

  pb.beforeSend = async (url, options) => {
    const prior = originalBeforeSend ? await originalBeforeSend(url, options) : options;
    const next = prior || options;
    let requestUrl: URL;
    try { requestUrl = new URL(url, pb.baseUrl); } catch { return { url, options: next }; }
    if (requestUrl.origin !== apiOrigin || typeof window === 'undefined') return { url, options: next };

    // ESA 边缘无视源站 no-store，长期缓存 API GET 响应并串给其他访客
    // （/api/blog-admin/step-up/status 曾被缓存后把已绑定用户误判成未绑定）。
    // 所有 GET/HEAD 追加一次性参数强制边缘 MISS，在 ESA 规则修正前兜底。
    const method = String((next as { method?: string }).method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      requestUrl.searchParams.set('_ts', Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    }

    const headers = new Headers(next.headers as HeadersInit | undefined);
    // 2026-11-16：管理头只随「管理上下文或已存在 step-up 凭证」的请求发出。
    // 之前对匿名公开 GET 也附带 X-Admin-Session / 指纹 / X-Requested-With，
    // 一是把后台会话标识铺到所有公开请求上，二是这类组合更容易被边缘 WAF 判定为可疑流量。
    //
    // 2026-11-27 Task 4：分析下钻/导出同样走 requireAdminStepUp，step-up 过期时
    // 也必须先带上 session / 指纹 / 客户端时间，服务端才能返回可恢复的 403
    // ADMIN_STEP_UP_REQUIRED（而不是当成匿名请求 401 后被静默重试）。
    const stored = readAdminStepUp();
    const isAdminApi = requestUrl.pathname.indexOf('/api/blog-admin') === 0
      || requestUrl.pathname.indexOf('/api/analytics/drilldown') === 0
      || requestUrl.pathname.indexOf('/api/analytics/export') === 0;
    if (isAdminApi || stored) {
      headers.set('X-Admin-Session', getAdminClientSession());
      headers.set('X-Browser-Fingerprint', await getBrowserFingerprint());
      headers.set('X-Auth-Client-Time', new Date().toISOString());
      headers.set('X-Requested-With', 'XMLHttpRequest');
    }
    if (stored) headers.set('X-Admin-Step-Up', stored.credential);
    const recoveryCode = sessionStorage.getItem(RECOVERY_CODE_KEY);
    if (recoveryCode && isAdminRecoveryHeaderPath(requestUrl.pathname)) {
      headers.set('X-Admin-Recovery-Code', recoveryCode);
    }
    next.headers = Object.fromEntries(headers.entries());
    return { url: requestUrl.toString(), options: next };
  };
}
