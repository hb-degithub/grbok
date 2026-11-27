import type { ReactNode } from 'react';

export default function MailSection({
  index,
  title,
  hint,
  as = 'h2',
  bodyClassName,
  children,
}: {
  index: string;
  title: string;
  hint?: string;
  as?: 'h2' | 'h3' | 'div';
  bodyClassName?: string;
  children: ReactNode;
}) {
  const titleCls = 'text-label font-semibold tracking-tight text-[var(--sf-ink)]';
  return (
    <section className="min-w-0 overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--sf-line)] px-3 py-2">
        <span className="font-mono text-caption tracking-[0.2em] text-[var(--sf-ink-3)]">{index}</span>
        {as === 'h3' ? (
          <h3 className={titleCls}>{title}</h3>
        ) : as === 'div' ? (
          <div className={titleCls}>{title}</div>
        ) : (
          <h2 className={titleCls}>{title}</h2>
        )}
        <span className="ml-1 h-px min-w-4 flex-1 bg-[var(--sf-line)]" aria-hidden="true" />
        {hint && (
          <span className="font-mono text-caption tracking-[0.12em] text-[var(--sf-ink-3)]">{hint}</span>
        )}
      </div>
      <div className={bodyClassName ?? 'p-3'}>{children}</div>
    </section>
  );
}
