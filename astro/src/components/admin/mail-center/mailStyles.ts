export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export const STATUS_TONE: Record<string, Tone> = {
  pending: 'neutral',
  processing: 'accent',
  retry: 'warning',
  sent: 'success',
  failed: 'danger',
  cancelled: 'neutral',
};

export const TONE_CHIP: Record<Tone, string> = {
  neutral: 'border-[var(--sf-line)] text-[var(--sf-ink-3)]',
  accent: 'border-[var(--sf-accent)] text-[var(--sf-accent)]',
  success: 'border-emerald-600/45 text-emerald-700 dark:border-emerald-400/45 dark:text-emerald-300',
  warning: 'border-amber-600/45 text-amber-700 dark:border-amber-400/45 dark:text-amber-300',
  danger: 'border-[var(--sf-danger)] text-[var(--sf-danger)]',
};

export const TONE_VALUE: Record<Tone, string> = {
  neutral: 'text-[var(--sf-ink)]',
  accent: 'text-[var(--sf-accent)]',
  success: 'text-emerald-700 dark:text-emerald-300',
  warning: 'text-amber-700 dark:text-amber-300',
  danger: 'text-[var(--sf-danger)]',
};

export const BTN_BASE =
  'inline-flex items-center justify-center gap-1.5 rounded-[3px] border font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_PRIMARY =
  'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)] hover:border-[var(--sf-accent-ink)] hover:bg-[var(--sf-accent-ink)]';
export const BTN_SECONDARY =
  'border-[var(--sf-line-control)] bg-[var(--sf-surface)] text-[var(--sf-ink)] hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)]';
export const BTN_MD = 'min-h-9 px-3 text-label';
export const BTN_SM = 'min-h-8 px-2.5 text-caption';

export const FILTER_ON = 'border-[var(--sf-accent)] bg-[var(--sf-accent)] text-[var(--sf-on-accent)]';
export const FILTER_OFF =
  'border-[var(--sf-line)] bg-[var(--sf-surface)] text-[var(--sf-ink-2)] hover:border-[var(--sf-line-strong)] hover:text-[var(--sf-ink)]';

export const INPUT_BASE =
  'min-w-0 rounded-[3px] border border-[var(--sf-line-control)] bg-[var(--sf-canvas)] text-label text-[var(--sf-ink)] placeholder:text-[var(--sf-ink-3)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--sf-accent)]';
export const INPUT_FULL = 'w-full px-2.5 py-1.5';
export const INPUT_SM = 'w-20 px-2 py-1';
export const LABEL = 'mb-1 block font-mono text-caption tracking-[0.08em] text-[var(--sf-ink-3)]';

export const TABLE_HEAD =
  'border-b border-[var(--sf-line)] bg-[var(--sf-canvas)] text-left font-mono text-caption uppercase tracking-[0.14em] text-[var(--sf-ink-3)]';
export const TABLE_ROW = 'border-b border-[var(--sf-line-soft)] transition-colors last:border-b-0 hover:bg-[var(--sf-canvas)]';
export const TH = 'whitespace-nowrap px-3 py-2 font-medium';
export const TD = 'whitespace-nowrap px-3 py-2 align-middle';

export const NOTE = 'text-caption leading-relaxed text-[var(--sf-ink-3)]';

export function cx(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(' ');
}
