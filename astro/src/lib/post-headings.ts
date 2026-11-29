/**
 * 正文标题解析与稳定 ID 注入（R6）。
 *
 * 背景：详情页旧实现按出现顺序注入 `heading-0`、`heading-1` 作为标题锚点。
 * 作者在前面插入一个新小节后，后面所有章节的序号整体后移，读者收藏/分享的
 * `#heading-3` 就会跳到另一个小节。本模块把「解析 + 注入」从页面里抽出来，
 * 改为按标题内容生成稳定 slug（同时可供 P1 的渲染缓存复用）。
 *
 * 契约：
 * - 稳定 ID 只取决于标题文本：保留中文/英文/数字与连字符，去掉行内 HTML 与
 *   标点，空白折叠为单个 `-`；空串回退 `section`；重名追加 `-2`、`-3`。
 * - 每个标题前额外输出一个零高度的旧锚点别名 `heading-N`，保证既有
 *   `#heading-N` 分享链接在关闭 JS 时也仍能定位（不依赖客户端脚本改写 hash）。
 * - 只处理 h2/h3（与旧实现一致），其余 HTML 原样返回。
 *
 * 纯函数、无副作用：页面在 `renderMarkdown()`（内部已完成 DOMPurify 净化）
 * 之后调用，注入的标签来自本模块自身生成的受限字符集，不引入外部内容。
 */

export interface PostHeading {
  /** 稳定 slug（写入标题元素 id，目录 href 用它） */
  id: string;
  /** 纯文本标题（目录展示用） */
  text: string;
  /** 2 或 3 */
  level: number;
  /** 旧序号锚点（heading-0、heading-1…），仅用于兼容历史链接 */
  legacyId: string;
}

export interface InjectedPostHeadings {
  html: string;
  headings: PostHeading[];
  /** 旧锚点 → 稳定 ID 映射（heading-0 → 安装依赖） */
  legacyToId: Record<string, string>;
}

/** h2/h3 匹配：与旧页面正则保持同一形状（渲染器输出的标题不带属性）。 */
const HEADING_PATTERN = /<(h[23])>([\s\S]*?)<\/\1>/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 解码常见 HTML 实体（marked / DOMPurify 会转义 & < > " '）。 */
function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    const key = entity.toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(Math.min(code, 0x10ffff)) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(Math.min(code, 0x10ffff)) : match;
    }
    return NAMED_ENTITIES[key] ?? match;
  });
}

/** 行内 HTML → 纯文本（保留可见文字，用于生成 id 与目录文案）。 */
export function extractHeadingText(html: string): string {
  return decodeEntities(String(html ?? '').replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 标题文本 → 可读稳定 slug。
 *
 * - NFKC 归一 + 小写：全角字母/数字与大小写差异不会产生两个 id；
 * - 只保留 Unicode 字母/数字/空白/连字符：中文保留可读，标点与符号被剥离；
 * - 空白折叠为 `-`，连续/首尾 `-` 收敛；空串回退 `section`。
 */
export function slugifyHeadingText(text: string): string {
  const cleaned = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  return cleaned || 'section';
}

/** 在 used 集合内取唯一 id：base、base-2、base-3…（只依赖内容，不依赖序号）。 */
function uniqueHeadingId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  const id = `${base}-${suffix}`;
  used.add(id);
  return id;
}

/**
 * 为正文 h2/h3 注入稳定 id，并返回目录数据与旧锚点别名。
 *
 * 返回值中的 `html` 与输入一一对应：每个 `<h2>` 前多一个零高度别名
 * `<span id="heading-N" data-heading-legacy="N" aria-hidden="true"></span>`。
 */
export function injectHeadingIds(html: string): InjectedPostHeadings {
  const source = typeof html === 'string' ? html : '';

  const matches = [...source.matchAll(HEADING_PATTERN)];
  if (matches.length === 0) {
    return { html: source, headings: [], legacyToId: {} };
  }

  // 旧锚点别名会占用 heading-N，稳定 id 必须先避开这些名字，
  // 否则「标题文本恰好是 heading 1」时会出现重复 id。
  const legacyIds = matches.map((_, index) => `heading-${index}`);
  const used = new Set<string>(legacyIds);

  const headings: PostHeading[] = [];
  const legacyToId: Record<string, string> = {};

  let index = 0;
  const replaced = source.replace(HEADING_PATTERN, (_match, tag: string, inner: string) => {
    const text = extractHeadingText(inner);
    const id = uniqueHeadingId(slugifyHeadingText(text), used);
    const legacyId = `heading-${index}`;
    const level = tag.toLowerCase() === 'h2' ? 2 : 3;

    headings.push({ id, text, level, legacyId });
    legacyToId[legacyId] = id;
    index += 1;

    // 别名在标题之前：旧链接滚动到与标题相同的位置（滚动偏移由页面 CSS 提供）。
    return `<span id="${legacyId}" data-heading-legacy="${index - 1}" aria-hidden="true"></span><${tag} id="${id}">${inner}</${tag}>`;
  });

  return { html: replaced, headings, legacyToId };
}
