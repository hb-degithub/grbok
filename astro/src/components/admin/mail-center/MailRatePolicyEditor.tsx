import { useEffect, useState } from 'react';
import { describePbError } from '../../../lib/pb-error';
import { notifyStepUpExpired } from '../../../lib/step-up-recovery';
import { getSecurityPolicies, putSecurityPolicies, type PolicyDto } from '../../../lib/admin-security-policy';
import MailSection from './MailSection';
import { BTN_BASE, BTN_MD, BTN_PRIMARY, INPUT_BASE, INPUT_SM, cx } from './mailStyles';

const MAIL_POLICY_LABELS: Record<string, string> = {
  account_mail_email: '验证码/验证邮件 · 同一邮箱',
  account_mail_ip: '验证码/验证邮件 · 同一 IP',
  account_mail_global: '验证码/验证邮件 · 全站',
  comment_notification: '评论通知邮件',
  outbound_global: '外发邮件 · 全站总阀',
  account_retention_notice: '账号保留提醒邮件',
};

export default function MailRatePolicyEditor() {
  const [dto, setDto] = useState<PolicyDto | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getSecurityPolicies()
      .then(setDto)
      .catch(() => setStatus({ ok: false, text: '无法读取发信策略（需要有效的二次验证会话）' }));
  }, []);

  const mailKeys = dto ? Object.keys(dto.policies).filter((k) => k in MAIL_POLICY_LABELS) : [];
  const patch = (key: string, field: 'limit' | 'windowSeconds', value: number) => {
    if (!dto) return;
    setDto({ ...dto, policies: { ...dto.policies, [key]: { ...dto.policies[key], [field]: value } } });
  };
  const save = async () => {
    if (!dto) return;
    setSaving(true);
    setStatus(null);
    try {
      setDto(await putSecurityPolicies(dto));
      setStatus({ ok: true, text: '发信频率已保存，即时生效。' });
    } catch (err: unknown) {
      if (notifyStepUpExpired(err)) {
        setStatus({ ok: false, text: '管理会话已过期，请重新验证动态口令' });
        return;
      }
      setStatus({ ok: false, text: describePbError(err, '保存失败：请检查数值边界与二次验证会话是否过期。') });
    } finally {
      setSaving(false);
    }
  };

  return (
    <MailSection index="01" title="发信频率">
      <p className="text-caption leading-relaxed text-[var(--sf-ink-3)]">单位时间内允许发送的邮件数量，超出后请求将被限流（返回 429 或静默丢弃）。调整即时生效。</p>
      {!dto && !status && (
        <p className="mt-2 font-mono text-caption tracking-[0.18em] text-[var(--sf-ink-3)]">加载中…</p>
      )}
      {dto && (
        <div className="mt-3 space-y-2">
          {mailKeys.map((key) => {
            const value = dto.policies[key];
            const bound = dto.bounds[key];
            return (
              <div
                key={key}
                className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-[var(--sf-line-soft)] pb-2 last:border-b-0 last:pb-0"
              >
                <span className="w-full text-caption text-[var(--sf-ink-2)] sm:w-56 sm:shrink-0">{MAIL_POLICY_LABELS[key]}</span>
                <span className="text-caption text-[var(--sf-ink-3)]">每</span>
                <input aria-label={`${key} 窗口秒`} type="number" className={cx(INPUT_BASE, INPUT_SM)} min={bound?.minWindow} max={bound?.maxWindow} value={value.windowSeconds} onChange={(e) => patch(key, 'windowSeconds', Number(e.target.value))} />
                <span className="text-caption text-[var(--sf-ink-3)]">秒最多</span>
                <input aria-label={`${key} 限额`} type="number" className={cx(INPUT_BASE, INPUT_SM)} min={bound?.minLimit} max={bound?.maxLimit} value={value.limit} onChange={(e) => patch(key, 'limit', Number(e.target.value))} />
                <span className="text-caption text-[var(--sf-ink-3)]">封（{bound ? `${bound.minLimit}-${bound.maxLimit}` : ''}）</span>
              </div>
            );
          })}
          <div className="pt-2">
            <button type="button" onClick={() => void save()} disabled={saving} className={cx(BTN_BASE, BTN_PRIMARY, BTN_MD)}>{saving ? '保存中…' : '保存频率设置'}</button>
          </div>
        </div>
      )}
      {status && (
        <p className={cx('mt-3 break-words text-label [overflow-wrap:anywhere]', status.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-[var(--sf-danger)]')}>{status.text}</p>
      )}
    </MailSection>
  );
}
