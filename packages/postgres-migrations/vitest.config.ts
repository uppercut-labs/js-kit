import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // These tests start a Postgres server the Unix way.
    exclude: process.platform === "win32" ? ["test/existing-tables.test.ts", "test/migrate.test.ts", "test/two-runners.test.ts"] : [],
    passWithNoTests: true,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    maxWorkers: 2,
  },
});
