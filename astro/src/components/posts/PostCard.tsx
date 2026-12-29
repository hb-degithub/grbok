import React from 'react';
import { motion, MotionConfig, type Variants } from 'framer-motion';
import type { PostCardPost } from '../../types/pocketbase';
import { withPocketBaseThumb } from '../../lib/pocketbase';

interface PostCardProps {
  /**
   * 卡片投影（B14）：列表只保证封面、标题、slug、摘要、日期、标签与阅读时长口径。
   * 完整 `Post` 仍然可以传入（它包含全部必填字段），但卡片不会读取 `views` / `seo_*`
   * / 作者等列表请求已经不再取的字段。
   */
  post: PostCardPost;
  /** 0 基位置，仅用于入场动效的错峰延迟。 */
  index?: number;
  /**
   * 展示用序号（1 基）。
   * 缺省为 index + 1；分页列表由 PostList 传入跨页连续序号，避免每页从 01 重来。
   */
  ordinal?: number;
}

/**
 * 文章行组件 —— 科幻简约改造后的「编号行」。
 *
 * 设计决策：
 * 1. 形态：编号 + 标题 + 摘要 + 元信息收进一条细线分隔的行，替代原来的
 *    玻璃拟态卡片；不再有圆角容器、内高光、上浮阴影。
 * 2. 信息层级：序号（等宽小字）→ 标题 → 摘要 → 标签 / 日期 / 阅读时长。
 *    封面改为小缩略图，避免它压过标题。
 * 3. 结构色全部走共享令牌 var(--sf-*)，深浅主题随 .dark 自动切换；
 *    唯一强调色只出现在 hover 的标题与箭头上。
 * 4. 整行仍是单个 <a>，保留 aria-label 与键盘焦点（全局 :focus-visible 轮廓）。
 */
const makeRowVariants = (index: number): Variants => ({
  hidden: { opacity: 0, y: 8 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.32, delay: Math.min(index, 12) * 0.04, ease: [0.22, 0.61, 0.36, 1] },
  },
});

/** 序号两位补零；非法输入回落到 01，保证列表不会出现空编号。 */
function formatOrdinal(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1;
  return String(safe).padStart(2, '0');
}

/** 既有阅读时长口径：每 300 个字符 1 分钟（与改造前的 `content.length / 300` 一致）。 */
const CHARS_PER_MINUTE = 300;

/**
 * 阅读分钟数 —— 口径冻结为改造前的 JS 字符串长度算法。
 *
 * `Math.max(1, Math.ceil(length / 300))`：中文按 1 个字符、emoji 按 2 个码元计
 * （因为用的是 JS 字符串 `.length`），空正文 / 不足 300 字符都算 1 分钟。
 *
 * 数据源优先级：列表投影的 `contentLength`（SSR 与客户端水合后都是它）→
 * 完整记录的 `content`（`PostList` 把 SSR 投影转成卡片的兼容路径）。
 */
function readingMinutes(post: PostCardPost): number {
  const length =
    typeof post.contentLength === 'number' && Number.isFinite(post.contentLength)
      ? post.contentLength
      : post.content?.length || 0;
  return Math.max(1, Math.ceil(length / CHARS_PER_MINUTE));
}

export default function PostCard({ post, index = 0, ordinal }: PostCardProps) {
  const formattedDate = new Date(post.published_at).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  const readingTime = readingMinutes(post);

  // 标签只来自既有的 post_tags 关系：post → post_tags(post_id) → expand.tag_id。
  // 关系记录本身没有 name 字段；expand 拿不到就不展示，不伪造标签数据。
  const tagNames = Array.from(
    new Set(
      (post.expand?.['post_tags(post_id)'] ?? [])
        .map((relation) => relation.expand?.tag_id?.name)
        .filter((name): name is string => Boolean(name)),
    ),
  );

  const ordinalLabel = formatOrdinal(ordinal ?? index + 1);
  const rowVariants = makeRowVariants(index);

  return (
    // reducedMotion="user"：保留入场动效接口，但跟随系统「减少动态效果」设置降级。
    <MotionConfig reducedMotion="user">
      {/*
        initial={false}：**不要在 SSR 首份 HTML 里写 opacity:0**。
        `initial="hidden"` 会被 framer-motion 渲成 style="opacity:0;transform:…"，
        关闭 JS（或水合前）整行文章就真的不可见——列表页会变成一片空白。
        直接以可见状态渲染，动效只保留 hover / reduced-motion 等不需要隐藏内容的部分。
      */}
      <motion.article variants={rowVariants} initial={false} animate="visible" className="group">
        <a
          href={`/posts/${post.slug}`}
          aria-label={`阅读文章：${post.title}`}
          className="relative block rounded-[6px] border-b border-[var(--sf-line-soft)] px-3 py-5 no-underline transition-colors duration-200 hover:bg-[var(--sf-surface-elevated)] focus-visible:bg-[var(--sf-surface-elevated)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] sm:px-4 sm:py-6"
        >
          {/* 左侧游标光条：悬停或键盘聚焦时从中心展开 */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-4 left-0 top-4 w-[2.5px] origin-center scale-y-0 rounded-full bg-[var(--sf-accent)] transition-transform duration-200 ease-out group-hover:scale-y-100 group-focus-within:scale-y-100"
          />
          <div className="flex items-start gap-x-4 gap-y-3 sm:items-center sm:gap-x-6">
            {/* 编号索引 */}
            <span
              aria-hidden="true"
              className="w-8 shrink-0 pt-1 font-mono text-caption leading-none tracking-[0.12em] text-[var(--sf-ink-3)] transition-colors duration-200 group-hover:text-[var(--sf-accent-ink)] sm:pt-0"
            >
              {ordinalLabel}
            </span>

            {/* 封面缩略 */}
            {post.cover && (
              <div className="h-14 w-20 shrink-0 overflow-hidden rounded-[6px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] sm:h-20 sm:w-28">
                <img
                  src={withPocketBaseThumb(post.cover, '320x0')}
                  alt={post.title}
                  width={112}
                  height={80}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.05]"
                />
              </div>
            )}

            {/* 正文 */}
            <div className="min-w-0 flex-1">
              <h3 className="break-words text-[1.0625rem] font-semibold leading-snug text-[var(--sf-ink)] transition-colors duration-200 [overflow-wrap:anywhere] group-hover:text-[var(--sf-accent-ink)] sm:text-lg">
                {post.title}
              </h3>

              {post.excerpt && (
                <p className="mt-1.5 line-clamp-2 break-words text-sm leading-relaxed text-[var(--sf-ink-3)] [overflow-wrap:anywhere]">
                  {post.excerpt}
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono text-caption tracking-[0.08em] text-[var(--sf-ink-3)]">
                {tagNames.map((name) => (
                  <span key={name} className="rounded-[4px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-2 py-0.5 text-[var(--sf-ink-2)] transition-colors duration-200 group-hover:border-[var(--sf-accent)] group-hover:text-[var(--sf-accent-ink)]">
                    {name}
                  </span>
                ))}
                <time dateTime={post.published_at}>{formattedDate}</time>
                <span aria-hidden="true" className="text-[var(--sf-line-strong)]">
                  /
                </span>
                <span>{readingTime} 分钟阅读</span>
              </div>
            </div>

            {/* 进入提示：只在桌面显示，hover 时右移并转为强调色 */}
            <span
              aria-hidden="true"
              className="hidden shrink-0 font-mono text-sm text-[var(--sf-line-control)] transition-transform duration-200 ease-out group-hover:translate-x-1.5 group-hover:text-[var(--sf-accent-ink)] sm:block"
            >
              →
            </span>
          </div>
        </a>
      </motion.article>
    </MotionConfig>
  );
}
