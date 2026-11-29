/**
 * SSR 专用「已净化的正文 HTML + 目录」渲染缓存（P1）。
 *
 * 背景：详情页每次请求都要同步跑 `renderMarkdown()`（marked + highlight.js +
 * KaTeX + DOMPurify）+ `stripDuplicateTitleHeading()` + 正则注入标题 ID。
 * 实测 30 短代码块 / 5,730 字符合成文章中位数 16.08 ms，高并发会把 Node 单线程
 * 事件循环挤满。这里按 R6 落地后的最终流水线缓存 `{ safeHtml, headings, hasMermaid }`。
 *
 * 安全红线（计划 §P1，233–234 行）：
 *   1. 只有 `status === 'published'` 的记录才允许查缓存 —— 撤稿后同一条记录即使
 *      id / 正文都没变，也不会命中旧缓存；非已发布状态既不读也不写缓存。
 *   2. Markdown 解析异常或净化器不可用时，`renderMarkdownDetailed()` 会返回
 *      `degraded: true` 的 `<pre>` 兜底产物；这种结果**绝不写入缓存**。
 *   3. 缓存键包含内容哈希：改正文 / 改标题立即产生新键，`views` 递增等无关
 *      元数据变化不会造成缓存抖动。`RENDERER_VERSION` 参与键，升级净化规则、
 *      高亮配置或标题锚点算法时递增它即可让旧进程外（重启 / 热更新）全量失效。
 *
 * 容量边界：同时限制最大条数、累计字节与单条体积（默认 128 条 / 16 MiB /
 * 单条 512 KiB），Map 迭代序即 LRU 序，命中后把条目搬到尾部；单条超限直接现算，
 * 避免巨型文章常驻内存。
 *
 * 模块边界：只在服务端（Astro SSR / vitest node 环境）引入，使用 `node:crypto`
 * 与 `Buffer`；绝不能被客户端岛屿 import。
 */
import { createHash } from 'node:crypto';
import { renderMarkdownDetailed, stripDuplicateTitleHeading } from './markdown';
import { injectHeadingIds, type PostHeading } from './post-headings';

/**
 * 渲染器版本。变更净化白名单、高亮语言集、KaTeX 配置或标题锚点算法时必须递增，
 * 旧条目会因键不同而整体不可达（进程重启后彻底释放）。
 */
export const RENDERER_VERSION = '2026-11-29.1';

/** 最大缓存条数。 */
export const MAX_ENTRIES = 128;
/** 最大累计字节数（按渲染产物估算体积计）。 */
export const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** 单条产物上限；超过则跳过缓存、每次现算。 */
export const MAX_ENTRY_BYTES = 512 * 1024;

/** 只有这个状态的文章才允许进入 SSR 公共渲染缓存。 */
export const PUBLISHED_POST_STATUS = 'published';

/** 每条缓存记录的固定开销（Map 节点、字符串头、对象头等）。 */
const ENTRY_OVERHEAD_BYTES = 96;
/** 每个目录项的固定开销（对象头 + 数组槽位）。 */
const HEADING_OVERHEAD_BYTES = 24;

/**
 * 渲染缓存只需要这几个字段；调用方可以直接传 PocketBase 文章记录，多出来的
 * `views` / `published_at` 等元数据会被忽略、也不参与缓存键（不写 index signature，
 * 避免页面为了类型兼容而做多余断言）。
 */
export interface PostRenderInput {
  id: string;
  title?: string | null;
  content?: string | null;
  status?: string | null;
}

/** 一次渲染的产物：净化后的正文 HTML、目录项与 mermaid 探测结果。 */
export interface PostRender {
  safeHtml: string;
  headings: PostHeading[];
  hasMermaid: boolean;
}

/** 底层渲染器的结果：产物 + 是否走了降级兜底（降级结果不入缓存）。 */
export interface PostRenderDocument {
  render: PostRender;
  degraded: boolean;
}

/** 可注入的底层渲染器（默认为真实 Markdown 流水线，单测可替换以统计调用次数）。 */
export type PostDocumentRenderer = (post: PostRenderInput) => PostRenderDocument;

/** 版本可以是常量，也可以是函数（单测用它模拟发布新版本）。 */
export type RendererVersionSource = string | (() => string);

export interface PostRenderCacheOptions {
  rendererVersion?: RendererVersionSource;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  renderDocument?: PostDocumentRenderer;
}

export interface PostRenderCacheStats {
  /** 当前缓存条数 */
  entries: number;
  /** 当前累计估算字节数 */
  totalBytes: number;
  hits: number;
  misses: number;
  evictions: number;
  /** 非 published（含缺失 status）而绕过缓存的次数 */
  skippedUnpublished: number;
  /** 单条体积超限而跳过缓存的次数 */
  skippedOversize: number;
  /** 渲染降级（`<pre>` 兜底 / 净化器不可用）而未缓存的次数 */
  skippedDegraded: number;
  /** 缺少可用 id 而无法生成稳定键的次数 */
  skippedInvalidId: number;
}

interface CacheEntry {
  render: PostRender;
  bytes: number;
}

/** 已发布状态判定：只认精确的 `published`，大小写/空格差异一律视为不放行。 */
export function isPublishedPostStatus(status: unknown): boolean {
  return status === PUBLISHED_POST_STATUS;
}

/** 正文内容哈希：`title + '\0' + content`，标题与正文任一变化都会换键。 */
export function hashPostSource(title: string | null | undefined, content: string | null | undefined): string {
  const source = `${typeof title === 'string' ? title : ''}\u0000${typeof content === 'string' ? content : ''}`;
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

/**
 * 缓存键：`${post.id}:${RENDERER_VERSION}:${sha256(title + '\0' + content)}`。
 *
 * 刻意不使用 `post.updated`：浏览量 `views` 递增会改写记录，用 `updated` 会让
 * 热点文章反复失效；内容哈希只在正文/标题真的变化时才换键。
 */
export function buildPostRenderCacheKey(post: PostRenderInput, version: string): string {
  const id = typeof post?.id === 'string' ? post.id : '';
  return `${id}:${version}:${hashPostSource(post?.title, post?.content)}`;
}

/** 估算一条渲染产物的常驻内存（UTF-8 字节 + 固定开销，标题目录一并计入）。 */
export function estimatePostRenderBytes(render: PostRender): number {
  const safeHtml = typeof render?.safeHtml === 'string' ? render.safeHtml : '';
  let bytes = ENTRY_OVERHEAD_BYTES + Buffer.byteLength(safeHtml, 'utf8');

  const headings = Array.isArray(render?.headings) ? render.headings : [];
  for (const heading of headings) {
    bytes += HEADING_OVERHEAD_BYTES;
    bytes += Buffer.byteLength(typeof heading?.id === 'string' ? heading.id : '', 'utf8');
    bytes += Buffer.byteLength(typeof heading?.text === 'string' ? heading.text : '', 'utf8');
    bytes += Buffer.byteLength(typeof heading?.legacyId === 'string' ? heading.legacyId : '', 'utf8');
  }

  return bytes;
}

/** 深拷贝一份渲染产物：缓存内部状态与调用方拿到的对象互不影响。 */
function clonePostRender(render: PostRender): PostRender {
  return {
    safeHtml: typeof render?.safeHtml === 'string' ? render.safeHtml : '',
    headings: Array.isArray(render?.headings)
      ? render.headings.map((heading) => ({ ...heading }))
      : [],
    hasMermaid: render?.hasMermaid === true,
  };
}

function emptyPostRender(): PostRender {
  return { safeHtml: '', headings: [], hasMermaid: false };
}

function assertLimit(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < 1) {
    throw new RangeError(`[markdown-cache] ${name} 必须是大于 0 的有限数值，收到：${String(value)}`);
  }
  return Math.floor(resolved);
}

/**
 * 默认渲染流水线（与 R6 后的详情页逐字一致）：
 * `renderMarkdown`（内部 marked → hljs/KaTeX → DOMPurify → class/style 白名单）
 * → `stripDuplicateTitleHeading` → `injectHeadingIds` → 探测 mermaid。
 */
export function renderPostDocument(post: PostRenderInput): PostRenderDocument {
  const content = typeof post?.content === 'string' ? post.content : '';
  const title = typeof post?.title === 'string' ? post.title : '';
  if (!content.trim()) return { render: emptyPostRender(), degraded: false };

  const rendered = renderMarkdownDetailed(content);
  let html = rendered.html;
  if (title && html) {
    html = stripDuplicateTitleHeading(html, title);
  }

  const injected = injectHeadingIds(html);
  return {
    render: {
      safeHtml: injected.html,
      headings: injected.headings,
      hasMermaid: injected.html.includes('class="mermaid"'),
    },
    degraded: rendered.degraded,
  };
}

/**
 * 双维有界 LRU 渲染缓存。
 *
 * 生产环境用模块级单例（`renderPostWithCache`）；单测用独立实例注入小上限与
 * 计数渲染器，避免共享状态互相干扰。
 */
export class PostRenderCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly rendererVersion: RendererVersionSource;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly renderDocument: PostDocumentRenderer;
  private totalBytes = 0;
  private counters = {
    hits: 0,
    misses: 0,
    evictions: 0,
    skippedUnpublished: 0,
    skippedOversize: 0,
    skippedDegraded: 0,
    skippedInvalidId: 0,
  };

  constructor(options: PostRenderCacheOptions = {}) {
    this.rendererVersion = options.rendererVersion ?? RENDERER_VERSION;
    this.maxEntries = assertLimit('maxEntries', options.maxEntries, MAX_ENTRIES);
    this.maxTotalBytes = assertLimit('maxTotalBytes', options.maxTotalBytes, MAX_TOTAL_BYTES);
    this.maxEntryBytes = assertLimit('maxEntryBytes', options.maxEntryBytes, MAX_ENTRY_BYTES);
    this.renderDocument = options.renderDocument ?? renderPostDocument;
  }

  /**
   * 渲染（或命中缓存）一篇文章。
   *
   * 调用顺序即安全边界：先校验 `status === 'published'`，再生成缓存键并读取；
   * 未发布 / 无 id / 降级 / 超长的结果都直接返回现算产物，不写入缓存。
   */
  render(post: PostRenderInput): PostRender {
    if (!isPublishedPostStatus(post?.status)) {
      // 撤稿 / 草稿 / 缺失状态：绝不查缓存，也绝不写入（撤稿不能因旧缓存放行）。
      this.counters.skippedUnpublished += 1;
      return this.renderDocument(post).render;
    }

    const id = typeof post?.id === 'string' ? post.id.trim() : '';
    if (!id) {
      this.counters.skippedInvalidId += 1;
      return this.renderDocument(post).render;
    }

    const key = buildPostRenderCacheKey(post, this.resolveVersion());
    const cached = this.entries.get(key);
    if (cached) {
      // LRU：命中后搬到 Map 尾部，表示最近使用。
      this.entries.delete(key);
      this.entries.set(key, cached);
      this.counters.hits += 1;
      return clonePostRender(cached.render);
    }

    this.counters.misses += 1;
    const rendered = this.renderDocument(post);

    if (rendered.degraded) {
      // 解析失败 / 净化器不可用：只服务这一次，不把故障结果固化成常驻缓存。
      this.counters.skippedDegraded += 1;
      return rendered.render;
    }

    const bytes = estimatePostRenderBytes(rendered.render);
    if (bytes > this.maxEntryBytes) {
      this.counters.skippedOversize += 1;
      return rendered.render;
    }

    this.entries.set(key, { render: clonePostRender(rendered.render), bytes });
    this.totalBytes += bytes;
    this.evictToLimits();

    return rendered.render;
  }

  /** 清空缓存与统计（测试入口 / 紧急回滚时丢掉全部常驻产物）。 */
  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.counters = {
      hits: 0,
      misses: 0,
      evictions: 0,
      skippedUnpublished: 0,
      skippedOversize: 0,
      skippedDegraded: 0,
      skippedInvalidId: 0,
    };
  }

  get stats(): PostRenderCacheStats {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      ...this.counters,
    };
  }

  /** 当前生效的渲染器版本（配置为函数时每次取最新值）。 */
  get version(): string {
    return this.resolveVersion();
  }

  private resolveVersion(): string {
    return typeof this.rendererVersion === 'function'
      ? String(this.rendererVersion())
      : String(this.rendererVersion);
  }

  /** 双维淘汰：条数或累计字节任一超限，就从最久未使用的一端删起。 */
  private evictToLimits(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;

      const entry = this.entries.get(oldest.value);
      this.entries.delete(oldest.value);
      if (entry) this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.counters.evictions += 1;
    }
  }
}

/** 生产单例：详情页每个请求共用；进程重启自然清空。 */
export const postRenderCache = new PostRenderCache();

/**
 * 详情页入口（P1）：缓存 `{ safeHtml, headings, hasMermaid }`。
 *
 * 页面必须**先取到文章并经过 `status === 'published'` 校验**再调用本函数；
 * 函数内部还会再校验一次状态，作为撤稿不命中旧缓存的最后一道防线。
 */
export function renderPostWithCache(post: PostRenderInput): PostRender {
  return postRenderCache.render(post);
}

/** 观测入口：日志 / 基准脚本读取当前缓存占用与命中情况。 */
export function getPostRenderCacheStats(): PostRenderCacheStats {
  return postRenderCache.stats;
}

/** 清空生产缓存（测试 / 紧急排障用；正常请求路径不要调用）。 */
export function clearPostRenderCache(): void {
  postRenderCache.clear();
}
