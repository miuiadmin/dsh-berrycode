import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'evals/**/*.test.ts'],
    exclude: process.env.BERRY_INCLUDE_ABLATION === '1' ? [] : ['evals/ablation-suite/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 15_000,
    poolOptions: {
      forks: {
        maxForks: 4,
      },
    },
  },
});
