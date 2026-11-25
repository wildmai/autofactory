import { join } from 'node:path';
import { type TestApp, createTestApp, skeleton } from '@factory/orchestrator/testing';
import { expect, test } from '@playwright/test';

for (const token of ['', 'console-test-token']) {
  test(`console ${token ? 'requires login with a configured token' : 'opens without login by default'}`, async ({
    page,
  }, testInfo) => {
    let app: TestApp | undefined;
    try {
      app = await createTestApp({
        ...skeleton,
        reset: false,
        env: {
          FACTORY_ADMIN_TOKEN: token,
          FACTORY_CONSOLE_DIR: join(import.meta.dirname, '../../apps/console/dist'),
        },
      });
      await app.start('api');
      const address = app.server!.server.address();
      if (!address || typeof address === 'string') throw new Error('No console address');
      const base = `http://127.0.0.1:${address.port}`;
      expect((await page.request.get(`${base}/api/projects`)).status()).toBe(token ? 401 : 200);
      await page.goto(base);
      if (token) {
        await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
        await page.getByLabel('Admin token').fill('wrong-token');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await expect(page.getByText('wrong token', { exact: true })).toBeVisible();
        await page.getByLabel('Admin token').fill(token);
        await page.getByRole('button', { name: 'Sign in' }).click();
      }
      await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Sign in' })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('console.png'), fullPage: true });
    } finally {
      await app?.stop();
    }
  });
}
