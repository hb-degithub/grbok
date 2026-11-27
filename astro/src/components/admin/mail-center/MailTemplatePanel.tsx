import { useMailTemplate } from '../../../hooks/domains/useMailCenter';
import type { TemplateItem } from '../../../lib/services/mailService';
import MailChip from './MailChip';
import MailSection from './MailSection';
import { BTN_BASE, BTN_MD, BTN_PRIMARY, BTN_SECONDARY, BTN_SM, INPUT_BASE, INPUT_FULL, LABEL, cx } from './mailStyles';

interface TemplatePanelProps {
  item: TemplateItem;
  ordinal: number;
  onSaved: () => void;
}

export default function MailTemplatePanel({ item, ordinal, onSaved }: TemplatePanelProps) {
  const { editing, form, saving, testing, message, hasAction, startEdit, setEditing, setForm, save, runTest } = useMailTemplate(item, onSaved);
  const fieldId = `tpl-${item.key}`;
  return (
    <MailSection
      index={String(ordinal).padStart(2, '0')}
      title={item.name}
      hint={`v${item.version}`}
      as="div"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-mono text-caption text-[var(--sf-ink-3)]">键：{item.key} · 分类：{item.category}</p>
        {item.builtin && <MailChip tone="neutral">内置</MailChip>}
      </div>
      {!editing && (
        <>
          <p className="mt-2 break-words text-label leading-relaxed text-[var(--sf-ink-2)] [overflow-wrap:anywhere]">主题模板：{item.subject_template}</p>
          <div className="mt-2 flex flex-wrap gap-1">
            {item.variables.map((v) => (
              <span key={v} className="rounded-[2px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-1.5 py-0.5 font-mono text-caption text-[var(--sf-ink-2)]">{v}</span>
            ))}
          </div>
          {item.required_variables.length > 0 && (
            <p className="mt-2 text-caption text-amber-700 dark:text-amber-300">必需变量：{item.required_variables.join(', ')}</p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={startEdit} className={cx(BTN_BASE, BTN_SECONDARY, BTN_SM)}>编辑</button>
            <button type="button" onClick={() => void runTest()} disabled={testing} className={cx(BTN_BASE, BTN_PRIMARY, BTN_SM)}>{testing ? '发送中…' : '发送测试邮件'}</button>
          </div>
        </>
      )}
      {editing && (
        <div className="mt-3 space-y-3">
          <div>
            <label className={LABEL} htmlFor={`${fieldId}-subject`}>主题模板（可用变量：{item.variables.map((v) => `{{${v}}}`).join(' ')}）</label>
            <input id={`${fieldId}-subject`} className={cx(INPUT_BASE, INPUT_FULL)} value={form.subject_template} onChange={(e) => setForm((p) => ({ ...p, subject_template: e.target.value }))} />
          </div>
          <div>
            <label className={LABEL} htmlFor={`${fieldId}-preheader`}>预览文本（preheader，收件箱列表里显示的摘要）</label>
            <input id={`${fieldId}-preheader`} className={cx(INPUT_BASE, INPUT_FULL)} value={form.preheader} onChange={(e) => setForm((p) => ({ ...p, preheader: e.target.value }))} />
          </div>
          <div>
            <label className={LABEL} htmlFor={`${fieldId}-title`}>正文标题</label>
            <input id={`${fieldId}-title`} className={cx(INPUT_BASE, INPUT_FULL)} value={form.title} onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))} />
          </div>
          <div>
            <label className={LABEL} htmlFor={`${fieldId}-paragraphs`}>正文段落（每行一段）</label>
            <textarea id={`${fieldId}-paragraphs`} className={cx(INPUT_BASE, INPUT_FULL)} rows={Math.max(3, form.paragraphs.split('\n').length + 1)} value={form.paragraphs} onChange={(e) => setForm((p) => ({ ...p, paragraphs: e.target.value }))} />
          </div>
          {hasAction && (
            <div>
              <label className={LABEL} htmlFor={`${fieldId}-action`}>按钮文字（链接地址由系统生成，不可改）</label>
              <input id={`${fieldId}-action`} className={cx(INPUT_BASE, INPUT_FULL)} value={form.action_label} onChange={(e) => setForm((p) => ({ ...p, action_label: e.target.value }))} />
            </div>
          )}
          <div>
            <label className={LABEL} htmlFor={`${fieldId}-footer`}>页脚</label>
            <input id={`${fieldId}-footer`} className={cx(INPUT_BASE, INPUT_FULL)} value={form.footer} onChange={(e) => setForm((p) => ({ ...p, footer: e.target.value }))} />
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void save()} disabled={saving} className={cx(BTN_BASE, BTN_PRIMARY, BTN_MD)}>{saving ? '保存中…' : '保存'}</button>
            <button type="button" onClick={() => setEditing(false)} className={cx(BTN_BASE, BTN_SECONDARY, BTN_MD)}>取消</button>
          </div>
        </div>
      )}
      {message && (
        <p className={cx('mt-3 break-words text-label [overflow-wrap:anywhere]', message.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-[var(--sf-danger)]')}>{message.text}</p>
      )}
    </MailSection>
  );
}
