import { existsSync, readdirSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// A package with a vitest.config.ts of its own runs its tests through its own "test" script.
const ownConfig = readdirSync('packages').filter((name) => existsSync(`packages/${name}/vitest.config.ts`));

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.{ts,tsx}'],
    exclude: ['**/node_modules/**', ...ownConfig.map((name) => `packages/${name}/**`)],
  },
});
