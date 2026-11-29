import { BaseService } from './baseService';
import type { RecordModel } from 'pocketbase';
import type { Comment } from '../../types/pocketbase';

// Comment 已经包含 id 字段，与 RecordModel 兼容
type CommentRecord = Comment & RecordModel;

/**
 * 公开评论只走视图集合 `public_comments`。
 *
 * 原因：`comments` 集合的 listRule 只放行管理员与文章作者，匿名/登录读者直接查
 * 会得到空列表甚至 403；而 `public_comments` 视图对公开读者开放，且已经内联了
 * 已审核（status = approved）与未删除（deleted = false）条件。
 *
 * 最近列表与首页计数必须共用下面这一份可见性条件，避免出现「数量里有、列表里没有」
 * （或反之）的口径漂移；`post_id.status = "published"` 把关联文章已下架/仍是草稿的
 * 评论一并排除（视图本身只过滤评论状态，不校验文章状态）。
 */
export const PUBLIC_COMMENT_COLLECTION = 'public_comments';
export const PUBLIC_COMMENT_FILTER =
  'status = "approved" && deleted = false && post_id.status = "published"';
/** 最近列表只渲染作者名与摘要。 */
export const PUBLIC_COMMENT_LIST_FIELDS = 'id,author_name,content';
/** 计数只需要 totalItems；id 是 PocketBase 允许的最小合法字段投影。 */
export const PUBLIC_COMMENT_COUNT_FIELDS = 'id';

class CommentSidebarService extends BaseService<CommentRecord> {
  constructor() {
    super(PUBLIC_COMMENT_COLLECTION);
  }

  /**
   * 获取最近的公开评论（已审核、未删除、关联文章已发布）
   */
  async getRecentApproved(limit: number = 5): Promise<Comment[]> {
    const result = await this.getList(1, limit, {
      filter: PUBLIC_COMMENT_FILTER,
      sort: '-created',
      fields: PUBLIC_COMMENT_LIST_FIELDS,
    });
    return result.items;
  }

  /**
   * 与最近列表同一可见性条件下的公开评论数量。
   *
   * 只读一条、只取 id；调用方（资料卡）负责在可见时才发起请求。
   */
  async getPublicCount(): Promise<number> {
    const result = await this.getList(1, 1, {
      filter: PUBLIC_COMMENT_FILTER,
      fields: PUBLIC_COMMENT_COUNT_FIELDS,
    });
    return result.totalItems;
  }
}

export const commentSidebarService = new CommentSidebarService();
