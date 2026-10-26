// docs/decisions/0016: the sign-in link, the setup wizard for a new project, and the Logs screen.
import { type Page, expect, test } from '@playwright/test';

const TOKEN = 'test-admin-token';

test.describe.configure({ mode: 'serial' });

let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
});
test.afterAll(async () => {
  await page.close();
});

test('signs in from the link factory start prints, and drops the token from the address bar', async () => {
  await page.goto(`/#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Monitor' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
});

test('adds a project with the setup wizard and watches the binding verify', async () => {
  await page.getByLabel('Project').selectOption({ label: 'New project…' });
  await expect(page.getByRole('heading', { name: 'New project' })).toBeVisible();
  await expect(page.getByTestId('env-checks')).toContainText('git');
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.getByLabel('Repository', { exact: true }).fill('acme/second-app');
  const next = page.getByRole('button', { name: 'Continue' });
  await expect(next).toBeDisabled();
  await page.getByLabel('Token', { exact: true }).fill('ghp_fake');
  await next.click();

  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('second-app');
  await expect(page.getByLabel('Short name', { exact: true })).toHaveValue('second-app');
  await page.getByLabel('Trigger label', { exact: true }).fill('ai');
  await page.getByLabel('Test', { exact: true }).fill('npm test');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByText('acme/second-app')).toBeVisible();
  await page.getByTestId('setup-create').click();
  await expect(page.getByTestId('binding-github')).toContainText('Verified', { timeout: 30_000 });
  await expect(page.getByText('Ready. Add the')).toBeVisible();

  const config = await page.evaluate(async () => {
    const projects = (await (await fetch('/api/projects')).json()) as Array<{
      slug: string;
      config: { triggers: { label: string }; checks: { test: string | null; build: string | null } };
    }>;
    return projects.find((p) => p.slug === 'second-app')?.config;
  });
  expect(config).toMatchObject({ triggers: { label: 'ai' }, checks: { test: 'npm test', build: null } });

  await page.getByRole('link', { name: 'Go to Monitor' }).click();
  await expect(page.getByLabel('Project')).toHaveValue(/.+/);
  await expect(page.getByLabel('Project').locator('option:checked')).toHaveText('second-app');
});

test('shows recent log lines, filters them and follows new ones', async () => {
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Logs' }).click();
  await expect(page.getByRole('heading', { name: 'Logs' })).toBeVisible();
  const lines = page.getByTestId('log-lines');
  await expect(lines).toContainText('harness versions');
  await expect(page.getByText('Live', { exact: true })).toBeVisible();

  await page.getByLabel('Filter logs').fill('no-such-line-anywhere');
  await expect(lines).toContainText('No lines match this filter');
  await page.getByLabel('Filter logs').fill('');
  await expect(lines).toContainText('harness versions');

  // A new issue makes the engine log its transitions; they arrive without a reload.
  await fetch('http://127.0.0.1:7398/open-issue', { method: 'POST' });
  await expect(lines).toContainText('work item transition', { timeout: 30_000 });

  // Raising the minimum level hides the info lines.
  await page.getByRole('group', { name: 'Minimum level' }).getByRole('button', { name: 'Error' }).click();
  await expect(lines).not.toContainText('harness versions');
});
