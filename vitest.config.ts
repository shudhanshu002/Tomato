import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Files share one database, and the dispatch worker would pick up another file's orders.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
