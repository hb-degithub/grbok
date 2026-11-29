import { BaseService } from './baseService';
import type { RecordModel } from 'pocketbase';

/**
 * 业务时区固定为 Asia/Shanghai（无夏令时）。
 *
 * 排期时间统一以 UTC 存储：带时区（Z / ±HH:MM）的输入直接转 UTC；
 * 后台日期时间控件产出的「无时区」本地时间按 +08:00 解释后再转 UTC。
 * 展示（把 UTC 换回上海时间）由 UI 负责，服务层只做存储归一化。
 */
const BUSINESS_TZ_OFFSET = '+08:00';

/**
 * 把排期输入归一化为 UTC ISO 字符串；空值返回 ''。
 *
 * 非法时间直接抛错，避免把无效排期写进数据库后被 cron 静默忽略
 * （调用方负责提示用户，见 useAdminPosts.savePost）。
 */
export function toUtcIso(value?: string | null): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const hasTimezone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw);
  const parsed = new Date(hasTimezone ? raw : `${raw}${BUSINESS_TZ_OFFSET}`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('无效的排期时间');
  }
  return parsed.toISOString();
}

export interface Post {
  id: string;
  title: string;
  slug: string;
  excerpt?: string;
  content?: string;
  cover?: string;
  status: 'draft' | 'published' | 'archived';
  author?: string;
  published_at?: string;
  /**
   * 计划发布时间（UTC ISO 字符串）。仅 status='draft' 时有意义：
   * 到点由 pb_hooks/scheduled_publish.pb.js 的 cron 发布并清空；
   * 立即发布、归档、撤稿都会清除它（服务端 hook 亦强制，防绕过）。
   */
  scheduled_at?: string;
  views?: number;
  is_pinned?: boolean;
  is_featured?: boolean;
  seo_title?: string;
  seo_description?: string;
  seo_keywords?: string;
  /** 该文章由 AI 一键成文创建（后台列表显示 AI 徽标） */
  is_ai?: boolean;
  created: string;
  updated: string;
}

type PostRecord = Post & RecordModel;

export interface PostFilter {
  status?: string;
  query?: string;
}

class AdminPostService extends BaseService<PostRecord> {
  constructor() {
    super('posts');
  }

  async getPosts(page: number = 1, perPage: number = 20, filter?: PostFilter) {
    const pb = this.getPocketBase();
    const parts: string[] = [];

    if (filter?.status && filter.status !== 'all') {
      parts.push(pb.filter('status = {:status}', { status: filter.status }));
    }

    if (filter?.query) {
      const safeKeyword = filter.query.replace(/["\\]/g, '');
      parts.push(pb.filter('(title ~ {:kw} || slug ~ {:kw} || excerpt ~ {:kw})', { kw: safeKeyword }));
    }

    const filterString = parts.length > 0 ? parts.join(' && ') : '';

    return this.getList(page, perPage, {
      filter: filterString || undefined, // 空字符串转为 undefined，避免 PocketBase 400
      sort: '-updated',
    });
  }

  async getPostById(id: string) {
    return this.getOne(id);
  }

  /** 写入前统一排期时区；undefined 表示调用方没有涉及该字段，保持原值。 */
  private withNormalizedSchedule(data: Partial<Post>): Partial<Post> {
    if (!('scheduled_at' in data) || data.scheduled_at === undefined) return data;
    return { ...data, scheduled_at: toUtcIso(data.scheduled_at) };
  }

  async createPost(data: Partial<Post>) {
    const pb = this.getPocketBase();
    if (!pb.authStore.record?.id) {
      throw new Error('未登录，无法保存文章');
    }
    return this.create({
      ...this.withNormalizedSchedule(data),
      author: pb.authStore.record.id,
    });
  }

  async updatePost(id: string, data: Partial<Post>) {
    return this.update(id, this.withNormalizedSchedule(data));
  }

  async deletePost(id: string) {
    return this.delete(id);
  }

  /**
   * 更新文章状态。
   *
   * scheduled_at 始终显式清空：立即发布、归档、撤稿/取消排期都不允许保留旧排期，
   * 否则到点后 cron 会把文章重新公开（撤稿复活）。服务端模型级 hook 同样强制该不变量。
   */
  async updatePostStatus(id: string, status: Post['status']) {
    const data: Record<string, unknown> = { status, scheduled_at: '' };
    if (status === 'published') {
      data.published_at = new Date().toISOString();
    }
    return this.update(id, data);
  }

  async getTags() {
    const pb = this.getPocketBase();
    return pb.collection('tags').getList(1, 100);
  }

  async getPostTags(postId: string) {
    const pb = this.getPocketBase();
    return pb.collection('post_tags').getList(1, 100, {
      filter: pb.filter('post_id = {:postId}', { postId }),
    });
  }

  async syncPostTags(postId: string, tagIds: string[]) {
    const pb = this.getPocketBase();
    const existing = await this.getPostTags(postId);
    const existingIds = existing.items.map(i => i.tag_id);
    const toRemove = existing.items.filter(i => !tagIds.includes(i.tag_id));
    const toAdd = tagIds.filter(id => !existingIds.includes(id)).filter(Boolean);

    await Promise.all(toRemove.map(i => pb.collection('post_tags').delete(i.id)));
    await Promise.all(toAdd.map(id => pb.collection('post_tags').create({ post_id: postId, tag_id: id })));
  }
}

export const adminPostService = new AdminPostService();