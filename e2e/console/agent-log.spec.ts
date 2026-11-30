import { expect, test } from '@playwright/test';

test('shows run status and logs using plain language for both harnesses', async ({ page }) => {
  const at = new Date().toISOString();
  const harnesses = ['claude_code', 'codex'] as const;
  const detail = {
    item: {
      id: 'log-preview',
      projectId: 'project',
      provider: 'github',
      externalKey: '#1',
      externalId: '1',
      url: 'https://example.com/issues/1',
      title: 'Agent log preview',
      body: '',
      kind: null,
      state: 'in_progress',
      size: null,
      riskFlags: [],
      budgetUsd: null,
      spentUsd: '0',
      triage: null,
      createdAt: at,
      updatedAt: at,
      board: null,
    },
    tasks: harnesses.map((harness) => ({
      id: harness,
      key: harness,
      title: 'Sample task',
      roleId: 'backend',
      roleVersion: 1,
      harness,
      state: 'running',
      cycle: 1,
      dependsOn: [],
      acceptance: [],
      branch: null,
      worktreePath: null,
      updatedAt: at,
    })),
    runs: harnesses.map((harness) => ({
      id: `${harness}-run`,
      taskId: harness,
      kind: 'worker',
      roleId: 'backend',
      roleVersion: 1,
      harness,
      cycle: 1,
      status: 'running',
      sessionId: null,
      startedAt: at,
      endedAt: null,
      usage: null,
      output: null,
      error: null,
    })),
    plan: null,
    checks: [],
    judgments: [],
    decisions: [],
    trackerLinks: [],
    findings: [],
  };
  await page.route('**/api/work-items/log-preview', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/events?run=*-run&type=run.log&limit=500', (route) =>
    route.fulfill({ json: [{ id: 1, createdAt: at, data: { text: 'Working on the task' } }] }),
  );
  await page.request.post('/api/session', { data: { token: 'test-admin-token' } });
  await page.goto('/runs/log-preview#agent');

  for (const harness of harnesses) {
    await page.getByTestId(`pick-${harness}`).click();
    await expect(page.getByRole('log', { name: 'Agent log' })).toContainText('Working on the task');
    await expect(page.getByText('Live output', { exact: true })).toBeVisible({ timeout: 3000 });
    await expect(page.getByText(/Streaming from|--output-format|codex exec/)).toHaveCount(0);
  }

  detail.runs[0]!.status = 'succeeded';
  await page.reload();
  await page.getByTestId('pick-claude_code').click();
  await expect(page.getByText('Final transcript', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download the raw transcript' })).toBeVisible();
});
