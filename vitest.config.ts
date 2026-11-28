import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'evals/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
});
