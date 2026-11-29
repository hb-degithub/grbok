/**
 * R4 测试专用 jsdom 类型垫片。
 *
 * 背景：`jsdom`（devDependency，用于在 Node 环境里做真实 XML 解析）不自带声明文件，
 * 仓库也没有安装 `@types/jsdom`。R4 的 sitemap/feed 测试只需要两个能力：
 * `new JSDOM(xml, { contentType })` 与 `window.document`，因此在这里做最小声明，
 * 避免为三个测试文件引入一个新依赖（且不影响运行时代码）。
 *
 * 新增依赖 `@types/jsdom` 后可删除本文件。
 */
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: { contentType?: string });
    readonly window: { readonly document: Document };
  }
}
