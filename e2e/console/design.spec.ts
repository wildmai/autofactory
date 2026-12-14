import { type Page, expect, test } from '@playwright/test';

const at = new Date().toISOString();
const longReport = `${'The layout and interaction checks passed. '.repeat(18)}Final evidence is available.`;
const item = {
  id: 'design-preview',
  projectId: 'project',
  provider: 'github',
  externalKey: 'GH #123',
  externalId: '123',
  url: 'https://example.com/issues/123',
  title: 'A simpler workspace',
  body: '# Goal\n\nMake daily work easier.',
  kind: 'feature',
  state: 'accepting',
  size: 'S',
  riskFlags: [],
  budgetUsd: null,
  spentUsd: '12.5',
  triage: null,
  createdAt: at,
  updatedAt: at,
  board: { stage: 'Act', agents: 'Ready for review', cycle: 1, live: false },
};
const task = {
  id: 'design-task',
  key: 'ui',
  title: 'Polish the workspace',
  roleId: 'frontend',
  roleVersion: 1,
  harness: 'claude_code',
  state: 'accepted',
  cycle: 1,
  dependsOn: [],
  acceptance: [],
  branch: null,
  worktreePath: null,
  updatedAt: at,
};
const detail = {
  item,
  tasks: [task],
  runs: [],
  plan: { version: 1, createdAt: at, body: { summary: longReport } },
  checks: [
    {
      taskId: task.id,
      cycle: 1,
      name: 'forbidden_paths',
      ok: true,
      summary: 'Changes are in the allowed files',
    },
  ],
  judgments: [
    {
      taskId: task.id,
      checkpoint: 'check.acceptance',
      modelRequested: 'jev-test',
      request: {
        state: {
          criterion: { id: 'AC1', text: 'The workspace fits a narrow screen without losing controls.' },
        },
      },
      answers: { met: { noul: 0.95 } },
    },
  ],
  decisions: [
    {
      taskId: task.id,
      cycle: 1,
      action: 'accept',
      ruleId: 'R1',
      decidedBy: 'supervisor',
      reason: longReport,
      createdAt: at,
    },
  ],
  trackerLinks: [],
  findings: [],
};

async function prepare(page: Page) {
  await page.request.post('/api/session', { data: { token: 'test-admin-token' } });
  await page.route('**/api/projects/*/work-items*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('view') !== 'history') return route.fulfill({ json: [item] });
    const search = params.get('q') ?? '';
    const next = params.get('offset') === '50';
    const rows = next ? [{ ...item, id: 'older', externalKey: 'GH #99' }] : [item];
    return route.fulfill({
      json: { items: rows.filter((row) => row.title.includes(search)), hasMore: !next && !search },
    });
  });
  await page.route('**/api/work-items/design-preview', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/work-items/design-preview/conversation', (route) =>
    route.fulfill({
      json: [
        {
          id: 'message',
          from: 'factory',
          at,
          deliveries: [],
          text: '# Review ready\n\n**All checks passed.**\n\n- Layout verified\n- Keyboard verified\n\n| Check | Result |\n| --- | --- |\n| Mobile | Pass |',
        },
      ],
    }),
  );
  await page.route('**/api/work-items/design-preview/timing', (route) =>
    route.fulfill({
      json: {
        totalMs: 60000,
        open: false,
        byPhase: { Plan: 10000, Do: 40000, Check: 10000, Act: 0, Wait: 0 },
        personMs: 0,
        agentMs: 40000,
        tasks: [],
        spans: [],
        itemRuns: [],
      },
    }),
  );
}

test('keeps reports readable, criteria expandable and work searchable', async ({ page }, testInfo) => {
  await prepare(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/runs/design-preview');
  await expect(page.getByText('1 of 1 tasks completed')).toBeVisible();
  const plan = page.locator('section[aria-labelledby="plan-h"]');
  await expect(plan.getByText(/Final evidence is available/)).toBeHidden();
  await plan.getByText('Read the full plan', { exact: true }).click();
  await expect(plan.locator('.markdown')).toContainText('Final evidence is available.');
  await page.screenshot({ path: testInfo.outputPath('overview-desktop.png'), fullPage: true });
  await page.getByRole('tab', { name: /Checks/ }).click();
  const criterion = page.locator('.criterion');
  await expect(criterion).not.toHaveAttribute('open', '');
  await criterion.locator('summary').click();
  await expect(criterion).toContainText('0.95');
  await page.getByRole('tab', { name: /Checks/ }).press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Timing' })).toBeFocused();
  await expect(page.getByTestId('timing-total')).toBeVisible();
  await page.getByRole('tab', { name: /Conversation/ }).click();
  await expect(page.getByRole('heading', { name: 'Review ready' })).toBeVisible();
  await expect(page.getByTestId('msg-factory').getByRole('listitem')).toHaveCount(2);
  await expect(page.getByTestId('msg-factory').getByRole('table')).toContainText('Mobile');
  await expect(page.locator('.conversation')).toHaveCSS('overflow-y', 'visible');
  await page.screenshot({ path: testInfo.outputPath('conversation-desktop.png'), fullPage: true });
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Runs', exact: true })
    .click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('row', { name: /GH #99/ })).toBeVisible();
  await page.getByLabel('Search work').fill('no match');
  await expect(page.getByText('No work matches your search.')).toBeVisible();
  await page.getByLabel('Search work').fill('simpler');
  await expect(page.getByRole('row', { name: /GH #123/ })).toBeVisible();
});

test('fits every console screen on a phone and preserves settings while switching categories', async ({
  page,
}, testInfo) => {
  await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  for (const [name, url] of [
    ['monitor', '/'],
    ['runs', '/runs'],
    ['agents', '/agents'],
    ['settings', '/settings'],
    ['logs', '/logs'],
    ...['overview', 'agent', 'checks', 'timing', 'conversation'].map((tab) => [
      tab,
      `/runs/design-preview#${tab}`,
    ]),
  ]) {
    await page.goto(url!);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    expect(
      await page.evaluate('document.documentElement.scrollWidth <= innerWidth'),
      `${name} should fit`,
    ).toBe(true);
    if (name === 'runs') {
      await expect(page.getByRole('row', { name: /GH #123/ })).toBeVisible();
      expect(await page.locator('.table-wrap').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await page.screenshot({ path: testInfo.outputPath(`${name}-mobile.png`), fullPage: true });
  }
  await page.goto('/agents');
  await page.getByLabel('Select role').selectOption('frontend');
  await expect(page.locator('#role-h')).toHaveText('Frontend developer');
  await page.goto('/settings');
  const sections = page.getByRole('navigation', { name: 'Settings sections' });
  await page.getByLabel('Project name', { exact: true }).fill('Updated workspace');
  await sections.getByRole('link', { name: 'People', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Project and bindings', exact: true })).toBeHidden();
  await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await sections.getByRole('link', { name: 'Project and bindings', exact: true }).click();
  await expect(page.getByLabel('Project name', { exact: true })).toHaveValue('Updated workspace');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  expect(errors).toEqual([]);
});
