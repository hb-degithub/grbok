import { TONE_VALUE, cx, type Tone } from './mailStyles';

export default function MailMetric({ label, value, tone }: { label: string; value: number | string; tone: Tone }) {
  return (
    <div className="min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 py-2.5">
      <p className="font-mono text-caption tracking-[0.14em] text-[var(--sf-ink-3)]">{label}</p>
      <p
        className={cx(
          'mt-1 font-display text-2xl font-black leading-none tracking-tight tabular-nums [overflow-wrap:anywhere]',
          TONE_VALUE[tone],
        )}
      >
        {value}
      </p>
    </div>
  );
}
