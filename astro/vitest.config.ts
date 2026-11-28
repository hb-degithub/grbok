import { configDefaults, defineConfig } from 'vitest/config';

// Vitest 配置 —— 复用 Astro 的 Vite 配置，确保 path alias 与 JSX 一致。
// 依赖：npm i -D vitest jsdom

/**
 * 源码/文件系统「合同测试」：在文件顶层静态 import node:fs / node:path，读取仓库源码文本做断言。
 *
 * 为什么它们不能在 jsdom 下跑（根因）：
 * Vitest 按运行环境决定 Vite 的 transformMode —— jsdom 走 web（浏览器解析条件），web 条件下
 * Node 内置模块会被外部化为浏览器 stub（日志：Module "node:fs" has been externalized for
 * browser compatibility），进入模块图时即抛 `Error: No such built-in module: node:`；
 * node 环境走 ssr，node: 内置模块按真实 Node 解析。因此这些文件必须使用 node 环境。
 *
 * 为什么在配置里按路径分派：仓库既有的 17 个同类测试用文件级 `// @vitest-environment node`
 * 文档注释实现同样效果。这 6 个文件缺少该注释，按「不改测试」的约束在这里集中声明。
 * 新增同类测试时，优先加文件级 @vitest-environment node 注释或追加到本清单。
 */
const NODE_FS_CONTRACT_TESTS = [
  'src/__tests__/static-inline-styles.test.ts',
  'src/__tests__/ui-tokens-typography.test.ts',
  'src/lib/__tests__/pocketbase-thumb.test.ts',
  'src/lib/__tests__/world-map-compliance.test.ts',
  'src/components/admin/__tests__/AdminConfirmDialog.migration.test.tsx',
  'src/components/stats/__tests__/StatsDashboard.a11y.test.tsx',
];

const TEST_FILE_GLOB = 'src/**/*.test.{ts,tsx}';

export default defineConfig({
  test: {
    // 共享默认值（各 project 通过 extends: true 继承 env / globals）。
    // 注意：不要在根层设置 include / environment —— `extends: true` 会把根层与 project
    // 的 include 数组「拼接」而不是覆盖，node 项目就会误收全部测试并在 node 环境下
    // 跑 React 测试（document is not defined）。include 与 environment 一律留在各 project 内。
    globals: true,
    // 强制测试进程使用 React 的开发构建：act 仅存在于 development/test 构建。
    // 若调用方 shell 带着 NODE_ENV=production（例如从生产模式 Node 服务派生的
    // 终端/agent 环境继承），react 会加载不含 act 的生产 CJS 构建，导致
    // @testing-library/react 全部报 "React.act is not a function"。
    // 测试不应依赖调用方 shell 的 NODE_ENV，这里固定为 test。
    env: {
      NODE_ENV: 'test',
    },
    // Vitest 4 已移除 environmentMatchGlobs，按环境拆 project 是官方替代方案。
    projects: [
      {
        // 文件系统/源码合同测试：真实 Node 内置模块（node:fs / node:path）。
        extends: true,
        test: {
          name: 'node-contracts',
          environment: 'node',
          include: [...NODE_FS_CONTRACT_TESTS],
        },
      },
      {
        // React 岛屿 / DOM 组件测试：继续使用 jsdom。
        extends: true,
        test: {
          name: 'jsdom-dom',
          environment: 'jsdom',
          include: [TEST_FILE_GLOB],
          exclude: [...configDefaults.exclude, ...NODE_FS_CONTRACT_TESTS],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/lib/**', 'src/hooks/**'],
    },
  },
  resolve: {
    alias: {
      // Astro 的 import.meta.env 在测试中需要 mock
    },
  },
});
