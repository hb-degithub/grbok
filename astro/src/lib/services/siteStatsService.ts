import { BaseService } from './baseService';
import { commentSidebarService } from './commentSidebarService';
import type { RecordModel } from 'pocketbase';

interface StatsRecord extends RecordModel {
  [key: string]: unknown;
}

export interface SiteCounts {
  posts: number;
  tags: number;
  comments: number;
}

/**
 * 计数只需要 totalItems；`id` 是 PocketBase 允许的最小合法字段投影。
 * 与 index.astro 的 SSR fetchCount 及 public_comments 计数保持同一裁剪口径。
 */
export const SITE_COUNT_FIELDS = 'id';

class SiteStatsService extends BaseService<StatsRecord> {
  constructor() {
    super('posts');
  }

  /**
   * 获取站点统计数据（文章、标签、评论数量）
   *
   * 评论数不再读受限的 `comments` 集合（读者/匿名拿不到），而是复用侧栏
   * 最近评论的 `public_comments` 可见性条件，保证「数量」与「列表」同口径。
   */
  async getSiteCounts(): Promise<SiteCounts> {
    const pb = this.getPocketBase();
    const [postsRes, tagsRes, comments] = await Promise.all([
      pb.collection('posts').getList(1, 1, {
        filter: 'status = "published"',
        fields: SITE_COUNT_FIELDS,
      }),
      pb.collection('tags').getList(1, 1, { fields: SITE_COUNT_FIELDS }),
      commentSidebarService.getPublicCount(),
    ]);
    return {
      posts: postsRes.totalItems,
      tags: tagsRes.totalItems,
      comments,
    };
  }

  /**
   * 资料卡只缺公开评论数：与最近评论同一公开可见性条件，单次最小字段请求。
   */
  getPublicCommentCount(): Promise<number> {
    return commentSidebarService.getPublicCount();
  }
}

export const siteStatsService = new SiteStatsService();
