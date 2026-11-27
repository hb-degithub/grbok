import type { ReactNode } from 'react';
import { TONE_CHIP, cx, type Tone } from './mailStyles';

export default function MailChip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-caption leading-none tracking-[0.08em]',
        TONE_CHIP[tone],
      )}
    >
      {children}
    </span>
  );
}
