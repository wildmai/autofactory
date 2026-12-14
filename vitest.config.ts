import { defineConfig } from 'vitest/config';

// Opt in only suites that do not reset the shared DB or require process isolation.
const pure = [
  'apps/console/src/**/*.test.tsx',
  'packages/contracts/test/**/*.test.ts',
  'packages/engine/test/{act,briefing,check,findings,machines,plan,retired,sections,timing}.test.ts',
];

const unitInclude = [
  'packages/*/test/**/*.test.ts',
  'apps/orchestrator/test/**/*.test.ts',
  'apps/cli/test/**/*.test.ts',
  'apps/console/src/**/*.test.tsx',
  'tools/*/test/**/*.test.ts',
];

export default defineConfig({
  test: {
    // The shared DB stays in one fork. Pure suites have a separate bounded thread pool.
    pool: 'forks',
    poolOptions: { forks: { singleFork: true }, threads: { minThreads: 1, maxThreads: 3 } },
    // Docs/decisions/0077: one temporary root per run, removed at the end (FACTORY_KEEP_TEST_TMP=1 keeps it).
    globalSetup: ['./tools/vitest/tmp-root.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: unitInclude, exclude: ['**/*.live.test.ts', ...pure] },
      },
      {
        extends: true,
        test: { name: 'pure', pool: 'threads', include: pure, exclude: ['**/*.live.test.ts'] },
      },
      {
        extends: true,
        test: { name: 'live', include: ['packages/*/test/**/*.live.test.ts'], testTimeout: 300_000 },
      },
      { extends: true, test: { name: 'e2e', include: ['e2e/fake/**/*.test.ts'], testTimeout: 120_000 } },
      {
        extends: true,
        test: { name: 'e2e-live', include: ['e2e/live/**/*.test.ts'], testTimeout: 1_800_000 },
      },
      // docs/decisions/0016: packs, installs with npm (needs the registry) and runs the installed CLI.
      {
        extends: true,
        test: { name: 'package', include: ['e2e/package/**/*.test.ts'], testTimeout: 600_000 },
      },
    ],
  },
});
