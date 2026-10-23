import { defineConfig } from 'vitest/config';

const unitInclude = [
  'packages/*/test/**/*.test.ts',
  'apps/orchestrator/test/**/*.test.ts',
  'tools/*/test/**/*.test.ts',
];

export default defineConfig({
  test: {
    // One fork at a time keeps memory low and lets DB tests share one database.
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 20_000,
    hookTimeout: 30_000,
    projects: [
      { extends: true, test: { name: 'unit', include: unitInclude, exclude: ['**/*.live.test.ts'] } },
      {
        extends: true,
        test: { name: 'live', include: ['packages/*/test/**/*.live.test.ts'], testTimeout: 300_000 },
      },
      { extends: true, test: { name: 'e2e', include: ['e2e/fake/**/*.test.ts'], testTimeout: 120_000 } },
      {
        extends: true,
        test: { name: 'e2e-live', include: ['e2e/live/**/*.test.ts'], testTimeout: 1_800_000 },
      },
    ],
  },
});
