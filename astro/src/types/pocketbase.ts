export type UserRole = 'reader' | 'author' | 'admin' | 'super_admin';

export interface User {
  id: string;
  email: string;
  name: string;
  avatar: string;
  role: UserRole;
  bio: string;
  verified: boolean;
  created: string;
  updated: string;
}

export interface ReaderRegisterData {
  /** 邮箱（可选，未提供时不发送验证邮件） */
  email?: string;
  password: string;
  passwordConfirm: string;
  name?: string;
  role: 'reader';
}

export interface Post {
  id: string;
  title: string;
  slug: string;
  content: string;
  excerpt: string;
  cover: string;
  status: 'draft' | 'published' | 'archived';
  author: string;
  published_at: string;
  views: number;
  is_pinned?: boolean;
  is_featured?: boolean;
  seo_title?: string;
  seo_description?: string;
  seo_keywords?: string;
  created: string;
  updated: string;
  expand?: {
    author?: User;
    'post_tags(post_id)'?: PostTag[];
  };
}

/**
 * 列表卡片（PostCard）实际读取的文章字段（B14）。
 *
 * 列表请求按 `POST_CARD_FIELDS` 投影后，记录里只有这些字段：
 * 封面、标题、slug、摘要、发布日期，以及阅读时长口径需要的信息。
 * 正文本身会在投影时被剥掉，只留 `contentLength`；`content` 仅作为
 * 完整记录的兼容回退（`PostList` 把 SSR 投影转成卡片时仍用它）。
 *
 * 不要在这里加 `views` / `seo_*` / `author` 等卡片不显示的字段：
 * 列表请求的字段集由 `hooks/usePocketBase.ts` 的 `POST_CARD_FIELDS` 决定，
 * 两边都加上才算真正取到；只加类型不会带来数据。
 */
export interface PostCardPost {
  id: string;
  title: string;
  slug: string;
  excerpt: string;
  cover: string;
  published_at: string;
  /** 列表投影出的正文真实字符数（JS `.length`，中文 1 / emoji 2）。 */
  contentLength?: number;
  /** 完整正文，仅用于兼容既有完整记录；列表投影里不存在。 */
  content?: string;
  /** 实际使用的标签关系（`post_tags(post_id).tag_id`）；取不到就不渲染标签。 */
  expand?: Post['expand'];
}

export interface PublicComment {
  id: string;
  post_id: string;
  author_name: string;
  content: string;
  parent_id: string | null;
  status: 'pending' | 'approved' | 'spam';
  created: string;
  updated: string;
  /** 点赞数 */
  likes?: number;
  /** 是否已编辑 */
  edited?: boolean;
  /** 编辑时间 */
  edited_at?: string;
  /** 是否已删除（软删除） */
  deleted?: boolean;
  /** 作者等级（1-5） */
  author_level?: number;
  /** 该条评论由 AI 生成（前台显示 AI 徽标） */
  is_ai?: boolean;
  /** AI 审核结论：''|'approve'|'spam'|'unsure'|'error'（空=未审核，仅后台可见） */
  ai_verdict?: string;
  /** AI 审核理由（仅后台可见） */
  ai_reason?: string;
  expand?: {
    post_id?: Post;
    parent_id?: PublicComment;
  };
}

export interface Comment extends PublicComment {
  author_email: string;
  status: 'pending' | 'approved' | 'spam';
  ip_address: string;
  expand?: {
    post_id?: Post;
    parent_id?: Comment;
  };
}

export interface NestedComment extends PublicComment {
  children: NestedComment[];
}

export interface CommentRealtimeEvent {
  action: 'create' | 'update' | 'delete';
  record: PublicComment;
}

export interface CommentFormData {
  author_name: string;
  author_email: string;
  content: string;
  parent_id?: string | null;
}

export interface Tag {
  id: string;
  name: string;
  slug: string;
  description: string;
  created: string;
  updated: string;
}

export interface PostTag {
  id: string;
  post_id: string;
  tag_id: string;
  created: string;
  updated: string;
  expand?: {
    post_id?: Post;
    tag_id?: Tag;
  };
}

export interface Setting {
  id: string;
  key: string;
  value: unknown;
  description: string;
  created: string;
  updated: string;
}


export interface FriendLink {
  id: string;
  name: string;
  url: string;
  description?: string;
  avatar?: string;
  status: 'show' | 'hide';
  sort_order?: number;
  created: string;
  updated: string;
}

export interface Announcement {
  id: string;
  title?: string;
  content: string;
  type: 'normal' | 'info' | 'warning' | 'important';
  enabled?: boolean;
  start_at?: string;
  end_at?: string;
  created: string;
  updated: string;
}


export interface AdminTotpBindingDto {
  id: string;
  label: string;
  revokedAt: string | null;
  current: boolean;
  created: string;
}

export interface MediaAsset {
  id: string;
  file: string;
  alt: string;
  uploader: string;
  size: number;
  usage_count: number;
  created: string;
  updated: string;
  expand?: {
    uploader?: User;
  };
}

export interface AuditLog {
  id: string;
  actor: string;
  action: string;
  target_collection: string;
  target_id: string;
  summary: string;
  ip: string;
  user_agent: string;
  created: string;
}
