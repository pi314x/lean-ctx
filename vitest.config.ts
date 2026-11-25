import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // bench/fixtures contains a test file of the fixture project; it is data, not a test of lean-context.
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000
  }
});
