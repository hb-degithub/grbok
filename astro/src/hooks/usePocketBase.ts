import { useCallback, useEffect, useRef, useState } from 'react';
import { postService } from '../lib/services/postService';
import { commentService } from '../lib/services/commentService';
import { runAfterAdminCredentialRevoked } from '../lib/admin-auth-lifecycle';
import { clearAdminStepUp } from '../lib/admin-step-up';
import { registerReader as registerReaderRequest, requestReaderOtp, requestVerification as requestVerificationRequest, verifyReaderOtp } from '../lib/blog-auth-client';
import { authService } from '../lib/services/authService';
import type { Post, ReaderRegisterData } from '../types/pocketbase';

/**
 * @deprecated 请使用领域特定的 Hooks，如 usePosts、useComments 等
 * 此 Hook 保留用于向后兼容，新代码应使用 Service 层和领域 Hooks
 */
export function usePocketBase() {
  const pb = authService.getPocketBase();

  return {
    pb,

    getPosts: useCallback(async (page = 1, perPage = 10) => {
      try {
        const result = await postService.getPublishedPosts(page, perPage);
        return { data: result, error: null };
      } catch (err) {
        console.error('获取文章列表失败:', err);
        return { data: null, error: err };
      }
    }, []),

    getPost: useCallback(async (slug: string) => {
      try {
        const result = await postService.getFirstListItem(
          pb.filter('slug = {:slug} && status = "published"', { slug }),
          { expand: 'author' }
        );
        return { data: result, error: null };
      } catch (err) {
        console.error('获取文章失败:', err);
        return { data: null, error: err };
      }
    }, [pb]),

    getComments: useCallback(async (postId: string) => {
      try {
        const result = await commentService.getPublicComments(postId);
        return { data: result, error: null };
      } catch (err) {
        console.error('获取评论失败:', err);
        return { data: null, error: err };
      }
    }, []),

    requestOTP: useCallback(async (email: string, altcha?: string) => {
      try {
        const result = await requestReaderOtp(email, altcha);
        return { data: { otpId: result.challengeId }, error: null };
      } catch (err) {
        console.error('发送 OTP 验证码失败:', err);
        return { data: null, error: err };
      }
    }, []),

    authWithOTP: useCallback(async (otpId: string, code: string) => {
      try {
        const result = await runAfterAdminCredentialRevoked(
          pb,
          () => clearAdminStepUp({ includeClientSession: true }),
          () => verifyReaderOtp(otpId, code),
        );
        // 所有角色均可通过 OTP 登录；admin/super_admin 进入后台时由 AdminGuard 强制 TOTP 二次验证
        return { success: true, data: result, error: null };
      } catch (err) {
        console.error('OTP login failed:', err);
        return { success: false, data: null, error: err };
      }
    }, [pb]),

    registerReader: useCallback(async (data: Omit<ReaderRegisterData, 'role'>) => {
      try {
        const accepted = await registerReaderRequest(data);
        return { success: true, data: accepted, error: null };
      } catch (err) {
        console.error('注册 reader 用户失败:', err);
        return { success: false, data: null, error: err };
      }
    }, []),

    requestVerification: useCallback(async (email: string, altcha?: string) => {
      try {
        await requestVerificationRequest(email, altcha);
        return { success: true, error: null };
      } catch (err) {
        console.error('发送验证邮件失败:', err);
        return { success: false, error: err };
      }
    }, []),
  };
}

export interface UsePostsResult {
  posts: Post[];
  loading: boolean;
  error: Error | null;
  totalPages: number;
  /** 重新拉取当前页（不刷新整页）；成功后清除 error。 */
  retry: () => void;
}

export interface UsePostsOptions {
  /**
   * 是否在挂载/查询变化时取数。
   *
   * R2：`/posts/`、`/tags/[slug]`、首页把当前页数据 SSR 直出后，PostList 首帧
   * 复用 `initialFeed`，用 `enabled: false` 抑制首次 effect，做到水合后零重复
   * 请求；只有用户主动翻页、切换标签或点击失败重试时才把它翻回 true。
   */
  enabled?: boolean;
}

/**
 * 已发布文章列表。
 *
 * 阅读路径的分页/重试契约：
 * - `retry()` 走一次真实的重新取数（retryToken 自增触发 effect），不是整页 reload；
 * - 重新取数开始时清掉上一次的 error，成功后也显式 `setError(null)`，
 *   避免「重试已经成功、界面还停在失败态」；
 * - 用请求序号（requestSeq）丢弃过期响应：切页码/切标签后，先发后到的旧请求
 *   不会把新页码的数据覆盖回旧页；
 * - 标签不存在、标签下没有关联文章都是真实空态（posts 为空、无 error），
 *   不当成失败，也不去查文章；
 * - 数据契约不变：仍是 tags → post_tags → posts 的既有关系查询与字段；
 * - 排序与服务端列表口径一致（`-published_at,-id`），保证 SSR 首屏与水合后
 *   翻页落在同一套稳定分页边界上。
 */
export function usePosts(
  page = 1,
  perPage = 10,
  tagSlug?: string,
  options: UsePostsOptions = {},
): UsePostsResult {
  const { enabled = true } = options;
  const [posts, setPosts] = useState<Post[]>([]);
  // SSR 直出的首帧不取数：初始 loading 跟随 enabled，避免闪一次骨架。
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);
  const [totalPages, setTotalPages] = useState(1);
  // retryToken 只用于触发重新取数，不参与查询参数，翻页/筛选的既有依赖保持不变。
  const [retryToken, setRetryToken] = useState(0);
  // 请求序号：同一 hook 实例内只有最新一次请求可以写状态。
  const requestSeq = useRef(0);
  // 已完成的查询指纹：用于在「enabled 从 false 翻回 true」的这一帧就显示加载态，
  // 而不是等 effect 跑完再 setLoading(true)——避免点击翻页后闪一帧「暂无文章」。
  const loadedKeyRef = useRef<string | null>(null);
  const requestKey = `${page}:${perPage}:${tagSlug ?? ''}:${retryToken}`;

  useEffect(() => {
    // R2：当前页已由 SSR 直出且 queryKey 一致时，首次 effect 不发请求。
    if (!enabled) {
      setLoading(false);
      return;
    }

    const pb = authService.getPocketBase();
    const seq = ++requestSeq.current;
    const isCurrent = () => seq === requestSeq.current;

    const fetchPosts = async () => {
      setLoading(true);
      // 新请求开始即视为上一次失败已失效；失败时下面会重新写入 error。
      setError(null);
      try {
        let filter = 'status = "published"';

        if (tagSlug) {
          const tagRes = await pb.collection('tags').getList(1, 1, {
            filter: pb.filter('slug = {:slug}', { slug: tagSlug }),
          });
          if (!isCurrent()) return;
          const tag = tagRes.items[0];
          if (!tag) {
            // 标签不存在是真空态，不是请求失败。
            loadedKeyRef.current = requestKey;
            setPosts([]);
            setTotalPages(1);
            setError(null);
            return;
          }
          const ptRes = await pb.collection('post_tags').getFullList({
            filter: pb.filter('tag_id = {:tagId}', { tagId: tag.id }),
            fields: 'post_id',
          });
          if (!isCurrent()) return;
          const postIds = ptRes.map((pt) => (pt as unknown as { post_id: string }).post_id);
          if (postIds.length === 0) {
            loadedKeyRef.current = requestKey;
            setPosts([]);
            setTotalPages(1);
            setError(null);
            return;
          }
          // PocketBase 0.22.48 的 filter 没有 `in` 运算符（`id in "a,b"` 会被
          // 服务端拒绝为 400），必须展开成括号 OR：`(id="a" || id="b" || …)`。
          // 与 posts-feed.ts 的 SSR 口径保持一致；标签关联文章极多时仍可能拼出
          // 较长的 URL（SSR 首屏已用分批规避，客户端翻页沿用单次请求）。
          const ids = postIds
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean);
          const idTerms = ids.map((_, index) => `id={:id${index}}`).join(' || ');
          const idParams = Object.fromEntries(ids.map((id, index) => [`id${index}`, id]));
          filter += pb.filter(` && (${idTerms})`, idParams);
        }

        const result = await pb.collection('posts').getList<Post>(page, perPage, {
          filter,
          sort: '-published_at,-id',
          expand: 'author',
        });
        if (!isCurrent()) return;

        loadedKeyRef.current = requestKey;
        setPosts(result.items);
        setTotalPages(result.totalPages);
        setError(null);
      } catch (err) {
        if (!isCurrent()) return;
        // 失败不能伪装成空数据：保留 error 供视图显示重试入口；
        // 同时清掉上一页的列表，避免把旧页码的内容当成当前页展示。
        loadedKeyRef.current = requestKey;
        setError(err as Error);
        setPosts([]);
        setTotalPages(1);
      } finally {
        if (isCurrent()) setLoading(false);
      }
    };

    fetchPosts();
  }, [page, perPage, tagSlug, retryToken, enabled, requestKey]);

  const retry = useCallback(() => setRetryToken((token) => token + 1), []);

  // 查询变了但 effect 还没跑完：这一帧就该是加载态（而不是旧的空/旧页数据）。
  const isPending = enabled && loadedKeyRef.current !== requestKey;

  return { posts, loading: enabled ? loading || isPending : false, error, totalPages, retry };
}
