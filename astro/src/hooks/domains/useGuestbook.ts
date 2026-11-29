import { useState, useCallback } from 'react';
import { getPocketBase } from '../../lib/pocketbase';

/** 服务端返回的留言记录（含审核字段）；创建与列表共用同一种映射。 */
interface GuestbookRecord {
  id?: unknown;
  nickname?: unknown;
  content?: unknown;
  created?: unknown;
  status?: unknown;
  ai_moderated?: unknown;
  ai_verdict?: unknown;
  ai_reason?: unknown;
}

export interface GuestbookMessage {
  id: string;
  nickname: string;
  content: string;
  created: string;
  /** 服务端真实审核状态：'pending' = 待审核，'show' = 已公开 */
  status: string;
  /** AI 审核是否已执行（由服务端写入，客户端提交值会被覆盖） */
  aiModerated: boolean;
  /** AI 审核结论：approve / spam / unsure / error；空字符串 = 未审核 */
  aiVerdict: string;
  /** AI 审核理由 */
  aiReason: string;
}

interface UseGuestbookReturn {
  messages: GuestbookMessage[];
  loading: boolean;
  error: boolean;
  page: number;
  totalPages: number;
  fetchMessages: (page?: number, perPage?: number) => Promise<void>;
  loadMore: () => Promise<void>;
  /**
   * 创建留言并返回服务端记录的真实 status / 审核字段。
   * 创建失败返回 null；本方法不刷新列表——由调用方按 status 决定是否刷新，
   * 从而保证 pending 0 次刷新、show 只刷新一次。
   */
  postMessage: (data: { nickname: string; content: string }) => Promise<GuestbookMessage | null>;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function mapMessage(record: GuestbookRecord): GuestbookMessage {
  return {
    id: asString(record.id),
    nickname: asString(record.nickname),
    content: asString(record.content),
    created: asString(record.created),
    status: asString(record.status),
    aiModerated: asBoolean(record.ai_moderated),
    aiVerdict: asString(record.ai_verdict),
    aiReason: asString(record.ai_reason),
  };
}

/**
 * 留言板数据管理 Hook（前台使用）
 * 支持分页加载和提交新留言；提交结果原样返回服务端记录，
 * 审核状态与 AI 字段不在客户端猜测。
 */
export function useGuestbook(): UseGuestbookReturn {
  const [messages, setMessages] = useState<GuestbookMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);

  const fetchMessages = useCallback(async (pageNum = 1, perPage = 20) => {
    setLoading(true);
    setError(false);
    try {
      const pb = getPocketBase();
      const result = await pb.collection('guestbook_messages').getList(pageNum, perPage, {
        sort: '-created',
        filter: 'status = "show"',
      });
      const items = (result.items as GuestbookRecord[]).map(mapMessage);
      if (pageNum === 1) {
        setMessages(items);
      } else {
        setMessages((prev) => [...prev, ...items]);
      }
      setPage(result.page);
      setTotalPages(result.totalPages);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (page >= totalPages) return;
    await fetchMessages(page + 1);
  }, [page, totalPages, fetchMessages]);

  const postMessage = useCallback(async (data: { nickname: string; content: string }): Promise<GuestbookMessage | null> => {
    try {
      const pb = getPocketBase();
      const record = await pb.collection('guestbook_messages').create({
        nickname: data.nickname,
        content: data.content,
        // PB 0.22 在 before-create 钩子之前校验必填字段；status 是必填，
        // 因此客户端只提交最低权限值 pending。服务端仍无条件覆盖：
        // 普通留言 pending、管理员自建 show，客户端伪造值不会生效。
        status: 'pending',
      });
      return mapMessage(record as GuestbookRecord);
    } catch {
      return null;
    }
  }, []);

  return {
    messages,
    loading,
    error,
    page,
    totalPages,
    fetchMessages,
    loadMore,
    postMessage,
  };
}
