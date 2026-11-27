import { useEffect } from 'react';
import { useSmtpConfig } from '../../../hooks/domains/useMailCenter';
import MailSection from './MailSection';
import { BTN_BASE, BTN_MD, BTN_PRIMARY, BTN_SECONDARY, INPUT_BASE, INPUT_FULL, LABEL, cx } from './mailStyles';

export default function MailSmtpSettingsPanel() {
  const { form, hasPassword, updatedAt, loading, saving, verifying, message, load, patch, save } = useSmtpConfig();
  useEffect(() => { void load(); }, [load]);
  if (loading) {
    return <p className="font-mono text-caption tracking-[0.18em] text-[var(--sf-ink-3)]">加载中…</p>;
  }
  return (
    <div className="space-y-3">
      <MailSection index="01" title="SMTP 发送配置">
        <p className="text-label leading-relaxed text-[var(--sf-ink-2)]">
          配置阿里云邮件推送（DirectMail）的 SMTP 参数。保存后立即生效，无需重启服务；密码加密存储且永不回显。
          {updatedAt && (
            <span className="ml-1 text-caption text-[var(--sf-ink-3)]">（上次更新：{new Date(updatedAt.replace(' ', 'T')).toLocaleString('zh-CN')}）</span>
          )}
        </p>
        <div className="mt-3 grid gap-x-4 gap-y-3 sm:grid-cols-2">
          <div>
            <label className={LABEL} htmlFor="smtp-host">SMTP 主机</label>
            <input id="smtp-host" className={cx(INPUT_BASE, INPUT_FULL)} value={form.host} onChange={(e) => patch('host', e.target.value)} placeholder="smtpdm.aliyun.com" />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-port">端口（465=SSL，25/80=STARTTLS）</label>
            <input id="smtp-port" className={cx(INPUT_BASE, INPUT_FULL)} type="number" min={1} max={65535} value={form.port} onChange={(e) => patch('port', Number(e.target.value) || 465)} />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-username">SMTP 用户名（发信地址）</label>
            <input id="smtp-username" className={cx(INPUT_BASE, INPUT_FULL)} value={form.username} onChange={(e) => patch('username', e.target.value)} placeholder="noreply@mail.hlydwz.com" autoComplete="off" />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-password">SMTP 密码{hasPassword ? '（已保存，留空表示不修改）' : '（必填）'}</label>
            <input id="smtp-password" className={cx(INPUT_BASE, INPUT_FULL)} type="password" value={form.password} onChange={(e) => patch('password', e.target.value)} placeholder={hasPassword ? '••••••••' : 'DirectMail 的 SMTP 密码'} autoComplete="new-password" />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-from-address">发件人地址</label>
            <input id="smtp-from-address" className={cx(INPUT_BASE, INPUT_FULL)} value={form.from_address} onChange={(e) => patch('from_address', e.target.value)} placeholder="noreply@mail.hlydwz.com" />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-from-name">发件人名称</label>
            <input id="smtp-from-name" className={cx(INPUT_BASE, INPUT_FULL)} value={form.from_name} onChange={(e) => patch('from_name', e.target.value)} placeholder="个人博客" />
          </div>
          <div>
            <label className={LABEL} htmlFor="smtp-tls">TLS 模式</label>
            <select id="smtp-tls" className={cx(INPUT_BASE, INPUT_FULL)} value={form.tls_mode} onChange={(e) => patch('tls_mode', e.target.value)}>
              <option value="auto">自动（按端口判断）</option>
              <option value="implicit">Implicit SSL（465）</option>
              <option value="starttls">STARTTLS（25/80/587）</option>
            </select>
          </div>
          <div className="flex items-end pb-1">
            <label className="flex cursor-pointer items-center gap-2 text-label text-[var(--sf-ink-2)]">
              <input type="checkbox" checked={form.enabled} onChange={(e) => patch('enabled', e.target.checked)} className="h-4 w-4 rounded-[2px] border border-[var(--sf-line-control)] accent-[var(--sf-accent)]" />
              启用此配置（启用后全站邮件由此发出）
            </label>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" onClick={() => void save(false)} disabled={saving || verifying} className={cx(BTN_BASE, BTN_SECONDARY, BTN_MD)}>{saving ? '保存中…' : '保存'}</button>
          <button type="button" onClick={() => void save(true)} disabled={saving || verifying} className={cx(BTN_BASE, BTN_PRIMARY, BTN_MD)}>{verifying ? '验证中…' : saving ? '保存中…' : '保存并验证连接'}</button>
        </div>
        {message && (
          <p className={cx('mt-3 break-words text-label [overflow-wrap:anywhere]', message.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-[var(--sf-danger)]')}>{message.text}</p>
        )}
      </MailSection>
      <MailSection index="02" title="阿里云邮件推送参数在哪里" as="h3">
        <ol className="list-decimal space-y-1.5 pl-5 text-label leading-relaxed text-[var(--sf-ink-2)]">
          <li>阿里云控制台 → 邮件推送（DirectMail）→ 发信域名：添加域名（如 mail.hlydwz.com）并按提示完成 DNS 验证（MX/SPF/DKIM 记录）。</li>
          <li>发信地址：新建发信地址（如 noreply@mail.hlydwz.com），类型选"触发邮件"，设置 SMTP 密码。</li>
          <li>SMTP 服务地址：<code className="rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-1 py-0.5 font-mono text-caption text-[var(--sf-ink-2)]">smtpdm.aliyun.com</code>，SSL 端口 465。</li>
          <li>把发信地址填到上方"SMTP 用户名"和"发件人地址"，SMTP 密码填到"SMTP 密码"。</li>
        </ol>
      </MailSection>
    </div>
  );
}
