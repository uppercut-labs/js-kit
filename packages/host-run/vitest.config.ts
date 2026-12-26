import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // These tests start an sshd of their own, which only macOS and Linux have.
    exclude: process.platform === 'win32' ? ['test/cli.test.ts', 'test/run.test.ts'] : [],
    passWithNoTests: true,
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
