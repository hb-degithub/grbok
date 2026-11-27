import React, { useId } from 'react';
import { UNKNOWN_VALUE, countryLevelLabel, formatNumber } from '../../lib/analytics/format';

/**
 * 观测站排行（设计 §4.2 / §7 / §8）。
 *
 * 公开页的国家 / 地区排行只有离散热度等级，绝不能把 level 翻译成数字；
 * 热门内容与来源才有浏览量。两者共用这一个列表组件：
 * - 提供 `level` 时只显示「热度：低 / 中 / 高」，不渲染任何数值；
 * - `value` 为 null 时显示「—」，不用 0 冒充；
 * - 可选中项渲染成真正的 button（键盘可操作），不伪造 tab 语义；
 * - `onSelect` 存在时按钮可被读屏读成「对象名 + 查看明细」；
 * - 序号对读屏可见（视觉数字同时 `aria-hidden`，避免重复朗读）；
 * - 不使用 `aria-label` 装饰无 role 的 `span`：读屏只认元素角色上的名字，
 *   文本用 `sr-only` 补足，脚注按「实际存在等级 / 实际存在数值」分别说明；
 * - `loading` 时有可读的 `role="status"`，空态不会与加载中混淆。
 */

export interface RankedBreakdownItem {
  key: string;
  label: string;
  /** 浏览量；null / undefined 表示不可用，显示占位符。 */
  value?: number | null;
  /** 访客·日（可选，仅内容类排行使用）。 */
  secondary?: number | null;
  /** 公开地理的离散热度等级；存在时不显示任何精确数值。 */
  level?: string | null;
  /** 站内链接（仅以 `/` 开头且非 `//` 时渲染为链接）。 */
  href?: string;
}

export interface RankedBreakdownProps {
  title: string;
  items: RankedBreakdownItem[];
  onSelect?: (key: string) => void;
  caption?: string;
  emptyText?: string;
  loading?: boolean;
  /** 加载中文案；默认「正在加载排行数据…」。 */
  loadingText?: string;
}

function safeHref(href: string | undefined): string | null {
  if (!href) return null;
  return href.startsWith('/') && !href.startsWith('//') ? href : null;
}

function levelOf(item: RankedBreakdownItem): string | null {
  return typeof item.level === 'string' && item.level.length > 0 ? item.level : null;
}

export default function RankedBreakdown({
  title,
  items,
  onSelect,
  caption,
  emptyText = '当前范围暂无数据',
  loading = false,
  loadingText = '正在加载排行数据…',
}: RankedBreakdownProps) {
  const headingId = useId();
  // 外层的 hasLevel 曾经被 map 内的同名常量遮蔽，导致脚注按「全部是等级」写。
  const levelCount = items.filter((item) => levelOf(item) !== null).length;
  const hasLevel = levelCount > 0;
  const hasValue = levelCount < items.length;
  const mixed = hasLevel && hasValue;

  const notes: string[] = [];
  if (mixed) notes.push('带热度等级的条目只展示档位，不公开精确访问量');
  else if (hasLevel) notes.push('公开页仅展示热度等级，不含精确访问量');
  if (hasValue) notes.push(`缺失值显示「${UNKNOWN_VALUE}」，不按 0 处理`);

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={loading}
      className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-5"
    >
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold tracking-tight text-[var(--sf-ink)]">
          {title}
        </h3>
        <span className="font-mono text-caption tracking-[0.14em] text-[var(--sf-ink-3)]">TOP {items.length}</span>
      </div>
      {caption ? <p className="mb-3 text-caption leading-relaxed text-[var(--sf-ink-3)]">{caption}</p> : null}
      {loading ? (
        <p role="status" className="m-0 py-2 text-xs text-[var(--sf-ink-3)]">
          {loadingText}
        </p>
      ) : null}

      {items.length === 0 ? (
        loading ? null : <p className="py-6 text-center text-sm text-[var(--sf-ink-3)]">{emptyText}</p>
      ) : (
        <ol className="m-0 list-none divide-y divide-[var(--sf-line-soft)] p-0 text-sm">
          {items.map((item, index) => {
            const href = safeHref(item.href);
            const itemLevel = levelOf(item);
            const itemHasLevel = itemLevel !== null;
            const labelContent = onSelect ? (
              <button
                type="button"
                onClick={() => onSelect(item.key)}
                className="min-w-0 flex-1 truncate rounded-[2px] border-0 bg-transparent p-0 text-left text-[var(--sf-ink-2)] transition-colors hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
              >
                {item.label}
                <span className="sr-only">（查看明细）</span>
              </button>
            ) : href ? (
              <a
                href={href}
                className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)] no-underline transition-colors hover:text-[var(--sf-accent-ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]"
              >
                {item.label}
              </a>
            ) : (
              <span className="min-w-0 flex-1 truncate text-[var(--sf-ink-2)]">{item.label}</span>
            );

            return (
              <li key={item.key} className="flex items-baseline gap-3 py-2">
                <span className="sr-only">第 {index + 1} 名，</span>
                <span
                  aria-hidden="true"
                  className="w-5 shrink-0 text-right font-mono text-caption text-[var(--sf-ink-3)] tabular-nums"
                >
                  {index + 1}
                </span>
                {labelContent}
                {itemHasLevel ? (
                  <>
                    <span className="shrink-0 rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-caption text-[var(--sf-ink-2)]">
                      热度：{countryLevelLabel(itemLevel)}
                    </span>
                    <span className="sr-only">（不公开精确数值）</span>
                  </>
                ) : (
                  <span className="flex shrink-0 items-baseline gap-2">
                    <span className="font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">
                      {formatNumber(item.value)}
                    </span>
                    <span className="sr-only"> 次浏览</span>
                    {item.secondary !== undefined && item.secondary !== null ? (
                      <span className="font-mono text-caption text-[var(--sf-ink-3)] tabular-nums">
                        访客·日 {formatNumber(item.secondary)}
                      </span>
                    ) : null}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {items.length > 0 && notes.length > 0 ? (
        <p className="mt-2 text-caption leading-relaxed text-[var(--sf-ink-3)]">{notes.join('；')}。</p>
      ) : null}
    </section>
  );
}
