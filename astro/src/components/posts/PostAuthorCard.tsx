/**
 * 文章作者名片（B16，计划 §16）。
 *
 * 契约：
 *   - SSR 已带合并数据（`post.expand.author`，由 `pb_hooks/public_author.pb.js` 在
 *     同一次 posts 查询里补出 `name`/`avatar`）时直接渲染，不发起任何请求；
 *   - 合并数据缺失（旧 PB / 钩子未生效）时，**水合后**才补一次公开作者请求；
 *   - 加载中 / 失败 / 头像为空都保持固定尺寸（h-6 头像盒 + 5.5rem 名字槽），
 *     名字到达时不会推动日期、阅读时长、浏览数，CLS 保持 0；
 *   - 名片是独立 `client:visible` 岛，失败/超时只落在自己的占位里，正文完全不受影响。
 *
 * 安全：只消费 `name` / `avatar` 两个可公开字段（白名单见 lib/public-author-card）。
 */
import React, { useEffect, useState } from 'react';

import {
  fetchPublicAuthorCard,
  resolveAuthorAvatarUrl,
  type PublicAuthorCard as PublicAuthorCardData,
} from '../../lib/public-author-card';

export interface PostAuthorCardProps {
  /** SSR 合并查询结果；缺失时传 null/undefined，由组件水合后补取。 */
  author?: { name?: string; avatar?: string } | null;
  /** posts.author 的 PocketBase 用户 id；缺失且无合并数据时不渲染名片。 */
  authorId?: string;
}

/** 头像盒尺寸固定，占位与真头像完全一致（防 CLS）。 */
const AVATAR_BOX_CLASS =
  'flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--sf-line)] text-caption text-[var(--sf-ink-2)]';

/** 名字槽固定宽度；过长名字 truncate，不撑开同行元信息。 */
const NAME_SLOT_CLASS = 'w-[5.5rem] shrink-0 truncate text-[var(--sf-ink-2)]';

function seededCard(author: PostAuthorCardProps['author']): PublicAuthorCardData | null {
  if (!author) return null;
  const name = typeof author.name === 'string' ? author.name.trim().slice(0, 60) : '';
  if (!name) return null;
  return { name, avatar: typeof author.avatar === 'string' ? author.avatar : '' };
}

export default function PostAuthorCard({ author, authorId }: PostAuthorCardProps) {
  // 水合前保持与 SSR 首帧一致：相对头像路径不在服务端解析，避免两端 src 不同。
  const [mounted, setMounted] = useState(false);
  const [fetched, setFetched] = useState<PublicAuthorCardData | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const seeded = seededCard(author);
  const authorKey = typeof authorId === 'string' ? authorId.trim() : '';

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    // 合并查询命中时直接使用 SSR 数据；既有 id 才补取，失败静默。
    if (seeded || !authorKey) return undefined;

    let cancelled = false;
    fetchPublicAuthorCard(authorKey)
      .then((card) => {
        if (cancelled) return;
        if (card) setFetched(card);
        else setUnavailable(true);
      })
      .catch(() => {
        if (!cancelled) setUnavailable(true);
      });

    return () => {
      cancelled = true;
    };
  }, [authorKey, seeded]);

  // 既没有合并数据也没有作者 id：名片缺失，不占位、不请求。
  if (!seeded && !authorKey) return null;

  const card = seeded ?? fetched;
  const state = card ? 'ready' : unavailable ? 'unavailable' : 'loading';
  const avatarUrl = resolveAuthorAvatarUrl(card?.avatar ?? '', { browser: mounted });
  const displayName = card ? card.name : state === 'unavailable' ? '—' : '';
  const initial = state === 'ready' ? displayName.charAt(0) : state === 'unavailable' ? '—' : '';

  return (
    <span
      data-author-card
      data-testid="post-author-card"
      data-author-state={state}
      className="flex min-w-0 items-center gap-2"
    >
      <span data-author-avatar className={AVATAR_BOX_CLASS} aria-hidden="true">
        {avatarUrl ? (
          <img
            data-author-avatar-img
            src={avatarUrl}
            alt=""
            className="h-full w-full object-cover"
            loading="lazy"
            decoding="async"
          />
        ) : (
          initial
        )}
      </span>
      <span data-author-name className={NAME_SLOT_CLASS}>
        {displayName}
      </span>
    </span>
  );
}
