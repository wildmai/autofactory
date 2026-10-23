import { defineConfig } from '@playwright/test';

// M5 acceptance: the console against the real API and SSE, backed by the fake stack (e2e/console/stack.ts).
export default defineConfig({
  testDir: 'e2e/console',
  testMatch: '*.spec.ts',
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:7399', trace: 'retain-on-failure' },
  webServer: {
    command: 'pnpm --filter @factory/console build && tsx e2e/console/stack.ts',
    url: 'http://127.0.0.1:7399/health',
    timeout: 180_000,
    reuseExistingServer: false,
    stdout: 'pipe',
  },
});
