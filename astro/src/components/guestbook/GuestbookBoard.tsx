import React, { useCallback, useEffect, useState } from 'react';
import { useGuestbook, type GuestbookMessage } from '../../hooks/domains/useGuestbook';
import GuestbookForm from './GuestbookForm';
import GuestbookWall from './GuestbookWall';

const PER_PAGE = 20;

/** 最近一次请求的类型：决定一次失败该显示在整块首屏、列表顶部还是列表底部。 */
type RequestKind = 'initial' | 'refresh' | 'more';

/**
 * 留言板容器：持有列表状态与分页逻辑，组合表单与留言墙。
 *
 * 提交反馈与刷新职责（B9）：
 * - 表单与容器共用同一个 `useGuestbook`，表单只拿到创建记录，不自行刷新；
 * - pending（普通留言）：1 次创建 + 0 次列表刷新，提示「已提交，等待审核」；
 * - show（直接公开）：1 次创建 + 恰好 1 次第一页刷新；
 * - 公开成功但刷新失败时保留「创建成功」事实，只提供读取重试（不会重复创建）。
 *
 * `useGuestbook` 把「首屏 / 刷新 / 加载更多」的失败都收敛成同一个 `error`，
 * 且失败时不清空已有留言。这里记录最近一次请求的类型，把同一个 `error`
 * 还原成三种可区分的界面状态：
 * - `initial`：还没有留言 → 整块错误态（`GuestbookWall` 的 `error` 分支）；
 * - `refresh`：有旧留言时刷新失败 → 保留留言，顶部提示「刷新失败」并可重试；
 * - `more`：加载更多失败 → 保留留言，底部就地提示并重试。
 *
 * 错误标记全部由 `error` 派生，因此任何一次成功刷新 / 成功加载更多都会
 * 立即清掉上一次的「加载更多失败」，不需要手动 reset 旧状态。
 */
export default function GuestbookBoard() {
  const { messages, loading, error, page, totalPages, fetchMessages, loadMore, postMessage } = useGuestbook();
  const [lastRequest, setLastRequest] = useState<RequestKind>('initial');

  useEffect(() => {
    void fetchMessages(1, PER_PAGE);
  }, [fetchMessages]);

  const handleLoadMore = useCallback(() => {
    // 请求进行中或已经取到最后一页时不再发请求。
    if (loading || page >= totalPages) return;
    setLastRequest('more');
    void loadMore();
  }, [loading, page, totalPages, loadMore]);

  const handleRefresh = useCallback(() => {
    setLastRequest('refresh');
    void fetchMessages(1, PER_PAGE);
  }, [fetchMessages]);

  /**
   * 创建留言：结果原样返回给表单；只有服务端确认公开（show）才刷新第一页一次。
   * pending 不刷新；刷新失败由 `error` + `lastRequest` 呈现为读取重试。
   */
  const handleSubmit = useCallback(async (data: { nickname: string; content: string }): Promise<GuestbookMessage | null> => {
    const created = await postMessage(data);
    if (!created) return null;
    if (created.status === 'show') {
      setLastRequest('refresh');
      await fetchMessages(1, PER_PAGE);
    }
    return created;
  }, [postMessage, fetchMessages]);

  const hasMessages = messages.length > 0;
  const loadingMore = loading && lastRequest === 'more';
  const loadMoreError = hasMessages && error && lastRequest === 'more';
  const refreshError = hasMessages && error && lastRequest === 'refresh';

  return (
    <div className="space-y-8">
      <GuestbookForm onSubmit={handleSubmit} />
      <GuestbookWall
        messages={messages}
        loading={loading}
        error={error}
        refreshError={refreshError}
        loadMoreError={loadMoreError}
        hasMore={page < totalPages}
        loadingMore={loadingMore}
        onLoadMore={handleLoadMore}
        onRetry={handleRefresh}
      />
    </div>
  );
}
