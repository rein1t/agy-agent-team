// 只正选仓库根目录的 mcp-server/tests，避免嵌套 checkout 中同名测试被误收集。
export default {
  test: {
    include: ['mcp-server/tests/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    globalSetup: ['mcp-server/tests/vitest-global-setup.mjs'],
    maxWorkers: 2,
    testTimeout: 15_000,
    hookTimeout: 20_000,
  },
};
