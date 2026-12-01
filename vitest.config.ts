import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'evals/**/*.test.ts'],
    exclude: process.env.BERRY_INCLUDE_ABLATION === '1' ? [] : ['evals/ablation-suite/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 15_000,
    // 打磨：本套件含 36 个分钟级真实大型项目集成 Demo（fast-import + gc + tsc，5k–100k 文件），
    // 在负载/AV 扫描高的主机上并发执行偶发墙钟超时。单次重试只兜底这类瞬时资源争用超时——
    // 真实断言/安全回归会两次都失败，不会被掩盖。
    retry: 1,
    poolOptions: {
      forks: {
        // 本机常有多个并行 agent 会话，默认 2；CI 由 BERRY_TEST_FORKS 设为 runner 实际核数。
        maxForks: Math.max(1, Number(process.env.BERRY_TEST_FORKS) || 2),
      },
    },
  },
});
