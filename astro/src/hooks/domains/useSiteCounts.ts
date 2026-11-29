import { useState, useEffect } from 'react';
import { siteStatsService } from '../../lib/services/siteStatsService';

interface Stat {
  label: string;
  value: string;
}

/** 首页 SSR 已经取到的公开计数，资料卡直接复用，避免二次请求。 */
export interface SiteCountSeed {
  posts?: number;
  tags?: number;
  comments?: number;
}

export interface UseSiteCountsOptions {
  /**
   * 只在资料卡真正可见且会渲染统计区时置为 true。
   * 首页通过 client:visible 水合，因此请求不会进入首屏等待链。
   */
  enabled?: boolean;
}

const LABELS = {
  posts: '文章',
  tags: '标签',
  comments: '评论',
} as const;

/** 尚未取到 / 取数失败时的占位符，ProfileCard 不会把它当数字做滚动动画。 */
const MISSING = '—';

function toValue(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : MISSING;
}

function toStats(seed: SiteCountSeed = {}): Stat[] {
  return [
    { label: LABELS.posts, value: toValue(seed.posts) },
    { label: LABELS.tags, value: toValue(seed.tags) },
    { label: LABELS.comments, value: toValue(seed.comments) },
  ];
}

/**
 * 站点统计 Hook - 用于 ProfileCard 显示文章、标签、评论数量
 *
 * B15：
 * - 文章/标签数优先复用首页 SSR 结果（props 传入），本 hook 不再请求它们；
 * - 只补公开评论数，且仅在 `enabled`（资料卡可见 + 登录态统计区）时请求；
 * - 请求与最近评论共用 `public_comments` 可见性条件，字段裁剪为 id。
 */
export function useSiteCounts(seed: SiteCountSeed = {}, options: UseSiteCountsOptions = {}) {
  const { posts, tags, comments } = seed;
  const enabled = options.enabled ?? true;
  const seededComments = typeof comments === 'number';
  const [stats, setStats] = useState<Stat[]>(() => toStats({ posts, tags, comments }));
  // 有评论种子时无需等待请求；否则等评论计数（或失败）后再展示整块统计。
  const [mounted, setMounted] = useState(seededComments);

  useEffect(() => {
    if (seededComments) {
      setMounted(true);
      return;
    }
    if (!enabled) return;

    let cancelled = false;
    setMounted(false);
    siteStatsService
      .getPublicCommentCount()
      .then((total) => {
        if (cancelled) return;
        setStats((prev) =>
          prev.map((stat) =>
            stat.label === LABELS.comments ? { ...stat, value: String(total) } : stat,
          ),
        );
      })
      .catch((err) => console.error('加载站点评论计数失败:', err))
      .finally(() => {
        if (!cancelled) setMounted(true);
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, seededComments]);

  return { stats, mounted };
}
