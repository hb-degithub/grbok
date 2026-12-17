import { getPocketBase } from '../pocketbase';
import { withAuthRequestHeaders } from '../security';
import { describePbError } from '../pb-error';
import { notifyStepUpExpired } from '../step-up-recovery';

export type AgentScope =
  | 'posts:read'
  | 'posts:write'
  | 'comments:read'
  | 'comments:moderate'
  | 'comments:reply'
  | 'tags:write';

export type AgentTokenStatus = 'active' | 'expired' | 'revoked';

export interface AgentTokenRecord {
  id: string;
  owner: string;
  owner_name: string;
  label: string;
  selector_prefix: string;
  scopes: AgentScope[];
  allowed_ips: string[];
  status: AgentTokenStatus;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  created: string;
}

export interface AgentAccessStatus {
  enabled: boolean;
  can_toggle_global: boolean;
  can_revoke_all: boolean;
  max_ttl_days: number;
  max_active_tokens: number;
  active_count: number;
  allowed_scopes: AgentScope[];
  tokens: AgentTokenRecord[];
}

export interface CreateAgentTokenInput {
  label: string;
  scopes: AgentScope[];
  ttl_days: number;
  allowed_ips?: string[];
}

export interface CreateAgentTokenResult {
  token: string;
  record: AgentTokenRecord;
}

const STATUS_PATH = '/api/blog-admin/agent/status';
const SETTINGS_PATH = '/api/blog-admin/agent/settings';
const TOKENS_PATH = '/api/blog-admin/agent/tokens';
const REVOKE_ALL_PATH = '/api/blog-admin/agent/tokens/revoke-all';

function handleAdminError(err: unknown, fallback: string): never {
  notifyStepUpExpired(err);
  const message = describePbError(err, fallback);
  if (message.includes('INVALID_TOKEN_LABEL')) throw new Error('Token 名称不能为空且不超过 64 个字符');
  if (message.includes('INVALID_SCOPES')) throw new Error('请至少选择一个合法的权限范围');
  if (message.includes('INVALID_TTL_DAYS')) throw new Error('有效期须在 1 到 90 天之间');
  if (message.includes('INVALID_ALLOWED_IPS')) throw new Error('IP / CIDR 白名单格式有误，请每行填写一个合法的 IPv4/IPv6 或网段');
  if (message.includes('MAX_ACTIVE_TOKENS_REACHED')) throw new Error('当前账号已达有效 Token 数量上限，请先吊销不再使用的 Token');
  if (message.includes('ADMIN_STEP_UP_REQUIRED')) throw new Error('请先完成 TOTP 动态口令二次验证');
  throw new Error(message);
}

export async function fetchAgentAccessStatus(): Promise<AgentAccessStatus> {
  try {
    const pb = getPocketBase();
    return await withAuthRequestHeaders(pb, () => pb.send<AgentAccessStatus>(STATUS_PATH, { method: 'GET' }));
  } catch (err) {
    handleAdminError(err, '加载 Agent 接入状态失败');
  }
}

export async function updateAgentApiEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
  try {
    const pb = getPocketBase();
    return await withAuthRequestHeaders(pb, () =>
      pb.send<{ enabled: boolean }>(SETTINGS_PATH, { method: 'PUT', body: { enabled } }),
    );
  } catch (err) {
    handleAdminError(err, '更新全局开关失败');
  }
}

export async function createAgentToken(input: CreateAgentTokenInput): Promise<CreateAgentTokenResult> {
  try {
    const pb = getPocketBase();
    return await withAuthRequestHeaders(pb, () =>
      pb.send<CreateAgentTokenResult>(TOKENS_PATH, { method: 'POST', body: input }),
    );
  } catch (err) {
    handleAdminError(err, '签发 Agent Token 失败');
  }
}

export async function revokeAgentToken(id: string): Promise<{ revoked: boolean; id: string; revoked_at: string }> {
  try {
    const pb = getPocketBase();
    return await withAuthRequestHeaders(pb, () =>
      pb.send<{ revoked: boolean; id: string; revoked_at: string }>(
        `${TOKENS_PATH}/${encodeURIComponent(id)}/revoke`,
        { method: 'POST', body: {} },
      ),
    );
  } catch (err) {
    handleAdminError(err, '吊销 Token 失败');
  }
}

export async function revokeAllAgentTokens(disableApi = true): Promise<{ revoked_count: number; disabled_api: boolean }> {
  try {
    const pb = getPocketBase();
    return await withAuthRequestHeaders(pb, () =>
      pb.send<{ revoked_count: number; disabled_api: boolean }>(
        REVOKE_ALL_PATH,
        { method: 'POST', body: { disable_api: disableApi } },
      ),
    );
  } catch (err) {
    handleAdminError(err, '批量吊销 Token 失败');
  }
}

/** 构造面向 Gemini Agent 的接口说明模板（绝不包含明文 Token） */
export function buildGeminiQuickstartPrompt(origin: string): string {
  const base = `${origin.replace(/\/+$/, '')}/api/agent/v1`;
  return [
    '你正在作为受限博客内容助手协助管理我的个人博客。',
    `API 基础地址：${base}`,
    '鉴权方式：请求头携带 Authorization: Bearer <BLOG_AGENT_TOKEN>（请从环境变量或我单独提供的安全参数读取，切勿硬编码或回显明文令牌）。',
    '',
    '可用受限接口（所有接口均不支持永久删除，且评论回复不触发外发邮件）：',
    '- GET  /me                         查看当前令牌权限与博主身份',
    '- GET  /posts                      列表查询（参数：status, tag, q, page, perPage, includeContent=1）',
    '- GET  /posts/:id                  按 ID 或 slug 获取完整文章',
    '- POST /posts                      新建文章（title, content, slug?, excerpt?, status?, scheduled_at?, tag_slugs?）',
    '- PATCH /posts/:id                 更新文章（自动写入版本历史快照，支持后台一键回滚）',
    '- POST /posts/:id/status           切换状态（status: draft|published|archived, scheduled_at?）',
    '- GET  /comments                   查询评论（参数：status, post_id, deleted, page, perPage）',
    '- PATCH /comments/:id/moderate     审核评论（status: approved|pending|spam, deleted?: boolean）',
    '- POST /comments/:id/reply         以博主名义回复评论（content）',
    '- POST /posts/:id/comments         以博主名义在文章下发表顶层评论（content）',
    '- GET  /tags                       查看标签及文章计数',
    '- POST /tags                       新建标签（name, slug?, description?）',
    '- PATCH /tags/:id                  编辑标签（name?, slug?, description?）',
  ].join('\n');
}
