import { expect, test } from '@playwright/test';

test('skips or deletes failed tracker writes and keeps them dismissed after reload', async ({
  page,
}, testInfo) => {
  const response = await fetch('http://127.0.0.1:7398/failed-writes', { method: 'POST' });
  expect(response.status).toBe(200);
  const { ids } = (await response.json()) as { ids: string[] };
  await page.goto('/');
  await page.getByLabel('Admin token').fill('test-admin-token');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Monitor' })).toBeVisible();
  const skipped = page.getByTestId(`attention-outbox-${ids[0]}`);
  const removed = page.getByTestId(`attention-outbox-${ids[1]}`);
  await expect(skipped.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(skipped.getByRole('button', { name: 'Skip', exact: true })).toBeVisible({ timeout: 5000 });
  await page.screenshot({ path: testInfo.outputPath('attention-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(skipped.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  expect(await page.evaluate('document.documentElement.scrollWidth > innerWidth')).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('attention-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await skipped.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(skipped).toHaveCount(0);
  await expect(removed).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await removed.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(removed).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await removed.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(removed).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Monitor' })).toBeVisible();
  await expect(skipped).toHaveCount(0);
  await expect(removed).toHaveCount(0);
});
