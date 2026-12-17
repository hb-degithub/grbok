import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import ConfirmDialog from '../ui/ConfirmDialog';
import {
  buildGeminiQuickstartPrompt,
  createAgentToken,
  fetchAgentAccessStatus,
  revokeAgentToken,
  revokeAllAgentTokens,
  updateAgentApiEnabled,
  type AgentAccessStatus,
  type AgentScope,
  type AgentTokenRecord,
  type CreateAgentTokenResult,
} from '../../lib/services/agentAccessService';
import { cn } from '../../lib/utils';

const PANEL = 'max-w-full overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]';
const PANEL_HEAD = 'border-b border-[var(--sf-line)] px-4 py-3 sm:px-5';
const PANEL_BODY = 'p-4 sm:p-5';
const LABEL_CLS = 'mb-1.5 block font-mono text-caption tracking-[0.08em] text-[var(--sf-ink-3)]';
const INPUT_CLS =
  'min-h-[40px] w-full min-w-0 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-surface)] px-3 py-2 text-[16px] leading-snug text-[var(--sf-ink)] outline-none transition-colors placeholder:text-[var(--sf-ink-3)] focus-visible:border-[var(--sf-accent)] focus-visible:ring-2 focus-visible:ring-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm';
const BTN_BASE =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-[3px] border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';
const BTN_PRIMARY = 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)] hover:border-[var(--sf-accent-ink)] hover:bg-[var(--sf-accent-ink)]';
const BTN_SECONDARY = 'border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]';
const BTN_DANGER = 'border-[var(--sf-danger)] bg-transparent text-[var(--sf-danger)] hover:bg-[var(--sf-danger)] hover:text-white';
const CHIP = 'inline-flex shrink-0 items-center rounded-[2px] border px-1.5 py-0.5 font-mono text-caption leading-none tracking-[0.06em]';

const STATUS_TONE = {
  active: 'border-emerald-600/45 text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300',
  expired: 'border-amber-600/45 text-amber-700 dark:border-amber-400/45 dark:text-amber-300',
  revoked: 'border-[var(--sf-line)] text-[var(--sf-ink-3)]',
} as const;

const STATUS_LABEL = {
  active: '生效中',
  expired: '已过期',
  revoked: '已吊销',
} as const;

const SCOPE_OPTIONS: { scope: AgentScope; title: string; description: string }[] = [
  { scope: 'posts:read', title: '读取文章', description: '查看文章列表与正文（含草稿与归档）' },
  { scope: 'posts:write', title: '管理/发布文章', description: '新建、编辑、发布、撤稿、归档、定时发布与打标签（禁止硬删，改文自动留快照）' },
  { scope: 'comments:read', title: '读取评论', description: '查看评论队列与评论者昵称/邮箱（不暴露原始 IP）' },
  { scope: 'comments:moderate', title: '审核评论', description: '批准、标垃圾或软隐藏评论（禁止篡改正文与硬删）' },
  { scope: 'comments:reply', title: '以博主名义回复', description: '以你的身份回复读者评论或发表留言（不触发外发邮件）' },
  { scope: 'tags:write', title: '管理标签', description: '新建和编辑标签名称、slug 与简介（禁止硬删）' },
];

const SCOPE_PRESETS: { id: string; label: string; scopes: AgentScope[] }[] = [
  {
    id: 'full',
    label: '全功能内容助手',
    scopes: ['posts:read', 'posts:write', 'comments:read', 'comments:moderate', 'comments:reply', 'tags:write'],
  },
  {
    id: 'comments',
    label: '仅审评与回复',
    scopes: ['posts:read', 'comments:read', 'comments:moderate', 'comments:reply'],
  },
  {
    id: 'readonly',
    label: '只读分析',
    scopes: ['posts:read', 'comments:read'],
  },
];

const TTL_PRESETS = [1, 7, 30, 90] as const;

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export default function AgentAccessManager() {
  const [status, setStatus] = useState<AgentAccessStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // 新建表单状态
  const [label, setLabel] = useState('');
  const [ttlDays, setTtlDays] = useState<number>(30);
  const [selectedScopes, setSelectedScopes] = useState<AgentScope[]>(SCOPE_PRESETS[0].scopes);
  const [allowedIpsText, setAllowedIpsText] = useState('');

  // 一次性明文展示弹窗
  const [issuedResult, setIssuedResult] = useState<CreateAgentTokenResult | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const tokenFieldRef = React.useRef<HTMLTextAreaElement>(null);

  // 吊销确认弹窗
  const [revokeTarget, setRevokeTarget] = useState<AgentTokenRecord | null>(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);

  // Gemini 接入模板折叠与复制
  const [guideOpen, setGuideOpen] = useState(false);
  const [copiedGuide, setCopiedGuide] = useState(false);

  const siteOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://hlydwz.com';
  const quickstartPrompt = useMemo(() => buildGeminiQuickstartPrompt(siteOrigin), [siteOrigin]);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchAgentAccessStatus();
      setStatus(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Agent 接入状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const toggleScope = (scope: AgentScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const handleToggleGlobal = async () => {
    if (!status || !status.can_toggle_global) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await updateAgentApiEnabled(!status.enabled);
      setStatus((prev) => (prev ? { ...prev, enabled: res.enabled } : prev));
      setNotice(res.enabled ? '已启用 Gemini Agent 远程受限接口' : '已熔断关闭 Gemini Agent 远程接口，所有令牌立即停止响应');
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换总开关失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) {
      setError('请填写 Token 名称（例如：Gemini 写作助手）');
      return;
    }
    if (selectedScopes.length === 0) {
      setError('请至少选择一个权限范围');
      return;
    }

    const allowedIps = allowedIpsText
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await createAgentToken({
        label: trimmed,
        scopes: selectedScopes,
        ttl_days: ttlDays,
        allowed_ips: allowedIps,
      });
      setIssuedResult(result);
      setCopiedToken(false);
      setLabel('');
      setAllowedIpsText('');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '签发 Token 失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeOne = async () => {
    if (!revokeTarget) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await revokeAgentToken(revokeTarget.id);
      setNotice(`已吊销令牌「${revokeTarget.label}」`);
      setRevokeTarget(null);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '吊销令牌失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAll = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await revokeAllAgentTokens(true);
      setNotice(`紧急熔断完成：已吊销 ${res.revoked_count} 个令牌并关闭全局接口开关`);
      setConfirmRevokeAll(false);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : '紧急熔断失败');
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, onSuccess: () => void, fallbackField?: HTMLTextAreaElement | null) => {
    setError('');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        onSuccess();
        return;
      }
    } catch {
      // 回退到 execCommand
    }
    if (fallbackCopyText(text)) {
      onSuccess();
      return;
    }
    if (fallbackField) {
      fallbackField.focus();
      fallbackField.select();
      fallbackField.setSelectionRange(0, text.length);
    }
    setError('浏览器限制了自动剪贴板写入，已为你全选明文，请直接按 Ctrl+C / 长按复制');
  };

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="space-y-5">
      {/* 顶部错误 / 成功提示 */}
      {error && (
        <div role="alert" className="rounded-[3px] border border-[var(--sf-danger)] bg-[var(--sf-surface)] px-4 py-3 text-sm text-[var(--sf-danger)] [overflow-wrap:anywhere]">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-[3px] border border-emerald-600/45 bg-[var(--sf-surface)] px-4 py-3 text-sm text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* 一次性明文 Token 居中弹窗（签发后立即置顶弹出，防止滚动位置导致漏看） */}
      {issuedResult && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="新签发令牌明文"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <section className="w-full max-w-xl rounded-[3px] border-2 border-[var(--sf-accent)] bg-[var(--sf-surface)] p-5 shadow-2xl">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[var(--sf-ink)]">
                令牌「{issuedResult.record.label}」已签发 — 仅展示这一次
              </h2>
              <p className="text-xs leading-5 text-[var(--sf-ink-3)]">
                服务端只保存加密摘要，关闭后无法再次找回。请立即复制并妥善保管，切勿提交到公开仓库。
              </p>
            </div>

            <div className="mt-4">
              <label htmlFor="issued-plaintext-token-field" className={LABEL_CLS}>
                明文 Token（点击文本框即可自动全选）
              </label>
              <textarea
                id="issued-plaintext-token-field"
                ref={tokenFieldRef}
                data-testid="issued-plaintext-token"
                readOnly
                rows={3}
                value={issuedResult.token}
                onFocus={(e) => {
                  e.currentTarget.select();
                  e.currentTarget.setSelectionRange(0, issuedResult.token.length);
                }}
                onClick={(e) => {
                  e.currentTarget.select();
                  e.currentTarget.setSelectionRange(0, issuedResult.token.length);
                }}
                className="w-full resize-none break-all rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-canvas)] p-3 font-mono text-xs leading-5 text-[var(--sf-ink)] outline-none focus-visible:border-[var(--sf-accent)] focus-visible:ring-2 focus-visible:ring-[var(--sf-accent)]"
              />
            </div>

            {error && (
              <p role="alert" className="mt-2 text-xs text-[var(--sf-danger)]">
                {error}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void copyText(
                  issuedResult.token,
                  () => {
                    setCopiedToken(true);
                    setTimeout(() => setCopiedToken(false), 2000);
                  },
                  tokenFieldRef.current,
                )}
                className={cn(BTN_BASE, BTN_PRIMARY)}
              >
                {copiedToken ? '已复制到剪贴板' : '复制明文 Token'}
              </button>
              <button
                type="button"
                onClick={() => setIssuedResult(null)}
                className={cn(BTN_BASE, BTN_SECONDARY)}
              >
                我已保存，关闭
              </button>
            </div>
          </section>
        </div>
      )}

      {/* 1. 全局状态与应急熔断 */}
      <section className={PANEL}>
        <div className={PANEL_HEAD}>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-base font-semibold tracking-tight text-[var(--sf-ink)]">Gemini Agent 远程受限接口</h1>
            <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
            <span className={cn(CHIP, status?.enabled ? STATUS_TONE.active : STATUS_TONE.revoked)}>
              {loading ? 'LOADING' : status?.enabled ? '已启用' : '已熔断关闭'}
            </span>
          </div>
          <p className="mt-1 text-xs leading-5 text-[var(--sf-ink-3)]">
            独立于原生 PocketBase 接口的最小权限通道：仅支持文章、评论、标签受限管理；硬编码禁止永久删除、禁止触碰高危系统设置、不触发对外 SMTP 发信，所有写操作均记入审计日志与文章版本快照。
          </p>
        </div>

        <div className={cn(PANEL_BODY, 'flex flex-wrap items-center justify-between gap-3')}>
          <div className="space-y-1 text-xs text-[var(--sf-ink-2)]">
            <div>接口前缀：<code className="font-mono text-[var(--sf-ink)]">/api/agent/v1/*</code></div>
            <div>
              当前有效令牌：<strong className="font-mono text-[var(--sf-ink)]">{status?.active_count ?? 0}</strong> / {status?.max_active_tokens ?? 10}
              {' · '}有效期上限：<strong className="font-mono text-[var(--sf-ink)]">{status?.max_ttl_days ?? 90}</strong> 天
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {status?.can_toggle_global && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => void handleToggleGlobal()}
                className={cn(BTN_BASE, status.enabled ? BTN_SECONDARY : BTN_PRIMARY)}
              >
                {status.enabled ? '关闭总开关（熔断）' : '启用 Agent 接口'}
              </button>
            )}
            {status?.can_revoke_all && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => setConfirmRevokeAll(true)}
                className={cn(BTN_BASE, BTN_DANGER)}
              >
                一键吊销全部并熔断
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 2. 签发新 Token */}
      <section className={PANEL}>
        <div className={PANEL_HEAD}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold tracking-tight text-[var(--sf-ink)]">签发新的受限令牌</h2>
            <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
            <span className="font-mono text-caption uppercase tracking-[0.16em] text-[var(--sf-ink-3)]">SCOPED TOKEN</span>
          </div>
        </div>

        <form onSubmit={handleCreateToken} className={cn(PANEL_BODY, 'space-y-4')}>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="agent-token-label" className={LABEL_CLS}>令牌名称</label>
              <input
                id="agent-token-label"
                type="text"
                maxLength={64}
                placeholder="例如：Gemini 写作助手"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className={INPUT_CLS}
                disabled={busy}
              />
            </div>

            <div>
              <span className={LABEL_CLS}>有效期（最长 90 天，禁止永不过期）</span>
              <div className="flex flex-wrap gap-2">
                {TTL_PRESETS.map((days) => (
                  <button
                    key={days}
                    type="button"
                    onClick={() => setTtlDays(days)}
                    className={cn(
                      BTN_BASE,
                      ttlDays === days ? BTN_PRIMARY : BTN_SECONDARY,
                    )}
                    aria-pressed={ttlDays === days}
                  >
                    {days} 天
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className={cn(LABEL_CLS, 'mb-0')}>授权权限范围（Scopes）</span>
              <div className="flex flex-wrap gap-1.5">
                {SCOPE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setSelectedScopes(preset.scopes)}
                    className="rounded-[2px] border border-[var(--sf-line-control)] px-2 py-0.5 font-mono text-caption text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-ink)]"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              {SCOPE_OPTIONS.map((item) => {
                const checked = selectedScopes.includes(item.scope);
                return (
                  <label
                    key={item.scope}
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-[3px] border p-3 transition-colors',
                      checked
                        ? 'border-[var(--sf-accent)] bg-[var(--sf-canvas)]'
                        : 'border-[var(--sf-line)] bg-[var(--sf-surface)] hover:border-[var(--sf-line-strong)]',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleScope(item.scope)}
                      className="mt-0.5 h-4 w-4 accent-[var(--sf-accent)]"
                    />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-[var(--sf-ink)]">
                        {item.title}
                        <code className="font-mono text-caption text-[var(--sf-ink-3)]">{item.scope}</code>
                      </span>
                      <span className="mt-0.5 block text-xs leading-5 text-[var(--sf-ink-3)]">{item.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <label htmlFor="agent-allowed-ips" className={LABEL_CLS}>
              可选来源 IP / CIDR 白名单（默认留空以兼容云端动态 IP，每行一个）
            </label>
            <textarea
              id="agent-allowed-ips"
              rows={2}
              placeholder="例如：&#10;203.0.113.10&#10;198.51.100.0/24"
              value={allowedIpsText}
              onChange={(e) => setAllowedIpsText(e.target.value)}
              className={cn(INPUT_CLS, 'font-mono text-xs')}
              disabled={busy}
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button type="submit" disabled={busy || loading} className={cn(BTN_BASE, BTN_PRIMARY)}>
              {busy ? '处理中…' : '签发新 Token'}
            </button>
          </div>
        </form>
      </section>

      {/* 3. 已有 Token 列表 */}
      <section className={PANEL}>
        <div className={PANEL_HEAD}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold tracking-tight text-[var(--sf-ink)]">已签发令牌</h2>
            <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
            <span className="font-mono text-caption text-[var(--sf-ink-3)]">共 {status?.tokens.length ?? 0} 条</span>
          </div>
        </div>

        <div className={PANEL_BODY}>
          {loading ? (
            <p className="text-sm text-[var(--sf-ink-3)]">正在加载令牌列表…</p>
          ) : !status || status.tokens.length === 0 ? (
            <p className="text-sm text-[var(--sf-ink-3)]">尚未签发任何 Agent 令牌。</p>
          ) : (
            <div className="space-y-3">
              {status.tokens.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-3.5 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[var(--sf-ink)]">{item.label}</span>
                      <span className={cn(CHIP, STATUS_TONE[item.status])}>{STATUS_LABEL[item.status]}</span>
                      <code className="font-mono text-caption text-[var(--sf-ink-3)]">{item.selector_prefix}</code>
                    </div>

                    <div className="flex flex-wrap gap-1">
                      {item.scopes.map((sc) => (
                        <span key={sc} className={cn(CHIP, 'border-[var(--sf-line)] text-[var(--sf-ink-2)]')}>
                          {sc}
                        </span>
                      ))}
                    </div>

                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--sf-ink-3)]">
                      <span>归属：{item.owner_name}</span>
                      <span>到期：{formatTime(item.expires_at)}</span>
                      <span>最近使用：{formatTime(item.last_used_at)}{item.last_used_ip ? ` (${item.last_used_ip})` : ''}</span>
                      {item.allowed_ips.length > 0 && (
                        <span>IP 白名单：{item.allowed_ips.join(', ')}</span>
                      )}
                    </div>
                  </div>

                  {item.status === 'active' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setRevokeTarget(item)}
                      className={cn(BTN_BASE, BTN_DANGER, 'shrink-0')}
                    >
                      立即吊销
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. Gemini 接入说明卡（不含明文 Token） */}
      <section className={PANEL}>
        <div className={PANEL_HEAD}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold tracking-tight text-[var(--sf-ink)]">Gemini Agent 接入说明模板</h2>
              <p className="mt-0.5 text-xs text-[var(--sf-ink-3)]">
                可直接复制给 Gemini（或你的脚本/自动化工具），模板不包含任何明文 Token。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void copyText(quickstartPrompt, () => {
                  setCopiedGuide(true);
                  setTimeout(() => setCopiedGuide(false), 2000);
                })}
                className={cn(BTN_BASE, BTN_SECONDARY)}
              >
                {copiedGuide ? '已复制模板' : '复制接口说明'}
              </button>
              <button
                type="button"
                onClick={() => setGuideOpen((v) => !v)}
                className={cn(BTN_BASE, BTN_SECONDARY)}
                aria-expanded={guideOpen}
              >
                {guideOpen ? '收起' : '展开预览'}
              </button>
            </div>
          </div>
        </div>
        {guideOpen && (
          <div className={PANEL_BODY}>
            <pre className="overflow-x-auto whitespace-pre-wrap rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] p-3 font-mono text-xs leading-5 text-[var(--sf-ink-2)]">
              {quickstartPrompt}
            </pre>
          </div>
        )}
      </section>

      {/* 单条吊销确认框 */}
      <ConfirmDialog
        open={revokeTarget !== null}
        title="吊销 Agent 令牌"
        message={revokeTarget ? `确定立即吊销「${revokeTarget.label}」？吊销后使用该令牌的 Agent 将立即失去访问权限，且不可恢复。` : ''}
        confirmLabel="确认吊销"
        danger
        onConfirm={() => void handleRevokeOne()}
        onCancel={() => setRevokeTarget(null)}
      />

      {/* 全量熔断确认框 */}
      <ConfirmDialog
        open={confirmRevokeAll}
        title="一键吊销全部令牌并熔断"
        message="将立即吊销所有生效中的 Agent 令牌并关闭全局接口总开关。任何远程 Agent 都会在毫秒级被阻断。"
        confirmLabel="确认熔断"
        danger
        onConfirm={() => void handleRevokeAll()}
        onCancel={() => setConfirmRevokeAll(false)}
      />
    </motion.div>
  );
}
