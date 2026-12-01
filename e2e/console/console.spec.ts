// M5 acceptance (section 17): open each screen, edit and publish a role, change a threshold, and watch a fake
// run move across the board without a reload. One stack (one database) serves the whole file, in order.
import { type Page, expect, test } from '@playwright/test';

const TOKEN = 'test-admin-token';
const CONTROL = 'http://127.0.0.1:7398';
const nav = (name: string) =>
  page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name, exact: true }).click();

test.describe.configure({ mode: 'serial' });

let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
});
test.afterAll(async () => {
  await page.close();
});

test('signs in with the admin token', async () => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Admin token').fill(TOKEN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Monitor' })).toBeVisible();
  await expect(page.getByText('Factory is online')).toBeVisible();
});

test('watches a fake run move across the board without a reload', async () => {
  await expect(page.locator('.health')).toHaveAttribute('title', 'Live updates on');
  // A marker on window survives only if the page is never reloaded.
  await page.evaluate(() => {
    (globalThis as unknown as { marker: number }).marker = 42;
  });
  const issue = (await (await fetch(`${CONTROL}/open-issue`, { method: 'POST' })).json()) as {
    externalKey: string;
  };
  const card = page.getByTestId(`card-${issue.externalKey}`);
  await expect(page.getByTestId('lane-Do').getByTestId(`card-${issue.externalKey}`)).toBeVisible();
  await expect(page.getByTestId('lane-Act').getByTestId(`card-${issue.externalKey}`)).toBeVisible({
    timeout: 90_000,
  });
  await expect(page.getByTestId(`attention-${issue.externalKey}`)).toBeVisible();
  expect(await page.evaluate(() => (globalThis as unknown as { marker?: number }).marker)).toBe(42);

  // Run detail: tasks, checks and the agent log for the run.
  await card.click();
  await expect(page.getByTestId('item-state')).toHaveText(/awaiting approval/i);
  for (const key of ['be', 'qa', 'rv']) await expect(page.getByTestId(`task-${key}`)).toBeVisible();
  await page.getByTestId('task-be').click();
  // Docs/decisions/0062: the selected task's checks and agent log are tabs; the task stays selected.
  await page.getByRole('tab', { name: /Checks/ }).click();
  await expect(page.getByTestId('check-forbidden_paths')).toBeVisible();
  await expect(page.getByTestId('pick-be')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab', { name: /Agent/ }).click();
  await expect(page.getByTestId('agent-log')).toBeVisible();
  await expect(page.getByTestId('check-forbidden_paths')).toHaveCount(0);
  // Docs/decisions/0066: elapsed time by PDCA phase, task, cycle and attempt.
  await page.getByRole('tab', { name: /Timing/ }).click();
  await expect(page.getByTestId('timing-total')).toBeVisible();
  await expect(page.getByTestId('timing-phase-Do')).toBeVisible();
  await expect(page.getByTestId('timing-cycle-be-1')).toContainText(/succeeded/i);

  // Approve from the Monitor's attention queue; the card leaves the board when the item is done.
  await nav('Monitor');
  await page.getByTestId(`attention-${issue.externalKey}`).getByRole('button', { name: 'Approve' }).click();
  await expect(card).toHaveCount(0);
  await nav('Runs');
  await expect(page.getByRole('row', { name: new RegExp(issue.externalKey) })).toContainText(/done/i);
});

test('opens an issue from the console and answers its questions on the run page (0058)', async () => {
  await nav('Monitor');
  await page.getByRole('button', { name: 'New issue' }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog).toContainText('on GitHub with the factory label');
  await dialog.getByLabel('Title').fill('Vague console request');
  await dialog.getByLabel('Description').fill('Make greet nicer.');
  await dialog.getByRole('button', { name: 'Open on GitHub' }).click();
  await expect(dialog).toBeHidden();

  const waiting = page.locator('[data-testid^="attention-"]', { hasText: 'Vague console request' });
  await expect(waiting.getByText('Needs info')).toBeVisible({ timeout: 60_000 });
  await waiting.getByRole('link', { name: 'Answer' }).click();
  await expect(page.getByTestId('asking')).toBeVisible();
  await expect(page.getByTestId('msg-person').filter({ hasText: 'Make greet nicer.' })).toContainText(
    'asking for this work',
  );
  const clarification = page.getByTestId('msg-factory').filter({ hasText: 'needs more detail' });
  await expect(clarification.filter({ hasText: 'empty name?' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(clarification).toHaveCount(1);
  await expect(clarification).toContainText('The greeting for an empty name is not stated.');

  await page.getByTestId('reply').fill('An empty name gives "Hello, stranger!".');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByTestId('msg-person').filter({ hasText: 'stranger' })).toBeVisible();
  await expect(page.getByTestId('item-state')).not.toHaveText(/needs info/i);

  // Commands work from the same box.
  await page.getByTestId('reply').fill('/factory stop');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('item-state')).toHaveText(/cancelled/i, { timeout: 60_000 });
});

test('asks the factory about the project from the Monitor (0060)', async () => {
  await nav('Monitor');
  const panel = page.getByTestId('ask-panel');
  await panel.getByTestId('ask-text').fill('What is waiting on me?');
  await panel.getByRole('button', { name: 'Ask' }).click();
  await expect(panel.getByTestId('ask-person')).toContainText('What is waiting on me?');
  await expect(panel.getByTestId('ask-factory')).toContainText('One item waits on you', { timeout: 30_000 });
  await expect(panel.getByTestId('ask-text')).toHaveValue('');
});

test('edits a role, tests it on the sample task and publishes it', async () => {
  await nav('Agents');
  await page.getByTestId('role-frontend').click();
  await expect(page).toHaveURL(/\/agents\/frontend$/);
  await expect(page.getByTestId('role-status')).toHaveText(/Published v1/);

  const prompt = page.getByLabel('System prompt');
  await prompt.fill(`${await prompt.inputValue()}\nKeep every README change under five lines.`);
  await page.getByLabel('Change note').fill('Shorter README edits');
  await page.getByLabel('Max minutes per run').fill('12');
  // Docs/decisions/0064: the quota per task starts at $20 and can be made unlimited.
  await expect(page.getByLabel('Cost reference per task (USD)')).toHaveValue('20');
  await page.getByTestId('role-cost').getByLabel('No reference').check();
  await expect(page.getByLabel('Cost reference per task (USD)')).toBeDisabled();
  await page.getByTestId('role-model').fill('claude-sonnet-5-5');
  await expect(page.getByTestId('role-status')).toHaveText('Unsaved changes');

  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByTestId('role-status')).toHaveText('Draft v2');
  await expect(page.getByTestId('version-2')).toContainText('draft');

  await page.getByRole('button', { name: 'Test on sample task' }).click();
  await expect(page.getByTestId('test-run').first()).toContainText('v2', { timeout: 60_000 });
  await expect(page.getByTestId('test-run').first()).toContainText('succeeded');

  await page.getByRole('button', { name: 'Publish v2' }).click();
  await expect(page.getByTestId('role-status')).toHaveText('Published v2');
  await expect(page.getByTestId('version-2')).toContainText('current');
  await expect(page.getByTestId('role-frontend')).toContainText('v2');
  await expect(page.getByTestId('role-frontend')).toContainText('claude-sonnet-5-5');
  // The published version is what the API now serves.
  const roles = await page.evaluate(async () => (await fetch('/api/roles')).json());
  const role = (
    roles as Array<{
      id: string;
      currentVersion: number;
      current: { prompt: string; spec: { model: string | null; budget: { max_cost_usd: number | null } } };
    }>
  ).find((r) => r.id === 'frontend')!;
  expect(role.currentVersion).toBe(2);
  expect(role.current.prompt).toContain('under five lines');
  expect(role.current.spec.model).toBe('claude-sonnet-5-5');
  expect(role.current.spec.budget.max_cost_usd).toBeNull();
});

test('turns every permission check off for a role in one click (0062)', async () => {
  await nav('Agents');
  await page.getByTestId('role-tester').click();
  await expect(page.getByTestId('role-status')).toHaveText(/Published v1/);
  await page.getByTestId('unrestrict').click();
  await expect(page.getByTestId('unrestricted')).toContainText('without permission checks');
  await expect(page.getByLabel('Permissions')).toHaveValue('bypassPermissions');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByTestId('role-status')).toHaveText('Draft v2');
  await expect(page.getByTestId('role-tester')).toContainText('Unrestricted');
  const roles = await page.evaluate(async () => (await fetch('/api/roles')).json());
  const tester = (roles as Array<{ id: string; draft: { spec: { permissions: unknown } } | null }>).find(
    (r) => r.id === 'tester',
  )!;
  expect(tester.draft?.spec.permissions).toEqual({
    claude: { permission_mode: 'bypassPermissions' },
    codex: { sandbox: 'danger-full-access' },
  });
  // Turning it off puts back the defaults; discarding drops the draft.
  await page.getByTestId('restrict').click();
  await expect(page.getByLabel('Permissions')).toHaveValue('acceptEdits');
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByTestId('role-status')).toHaveText(/Published v1/);
  await expect(page.getByTestId('unrestrict')).toBeVisible();
});

test('changes a Jev threshold and saves the settings', async () => {
  await nav('Settings');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByTestId('binding-github')).toContainText('Verified');
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Jev judgments' })
    .click();
  await expect(page.getByTestId('auto-value')).toHaveText('0.80');

  await page.getByTestId('threshold-auto').fill('90');
  await expect(page.getByTestId('auto-value')).toHaveText('0.90');
  await expect(page.getByText('At or above 0.90 the orchestrator routes on its own.')).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Policies and budgets' })
    .click();
  await page.getByLabel('Daily cost reference (USD)').fill('75');
  await page.getByTestId('budget-item').getByLabel('No reference').check();
  // Docs/decisions/0066: there is no change-size limit to set.
  await expect(page.getByText('Max changed lines per task')).toHaveCount(0);
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Harnesses' })
    .click();
  const claudeSlots = page.getByTestId('harness-claude_code').getByLabel('Concurrent slots');
  await expect(claudeSlots).toHaveAttribute('max', '10');
  await claudeSlots.fill('20');
  await expect(claudeSlots).toHaveValue('10');
  await page.getByTestId('harness-model-claude_code').fill('claude-haiku-5-5');
  await page.getByTestId('settings-save').click();
  await expect(page.getByText('Settings saved; new runs use them')).toBeVisible();
  await expect(page.getByTestId('settings-save')).toBeDisabled();

  const projects = await page.evaluate(async () => (await fetch('/api/projects')).json());
  const config = (
    projects as Array<{
      config: {
        jev: { thresholds: { auto: number } };
        budgets: { daily_usd: number | null; per_work_item_usd: number | null };
        checks: Record<string, unknown>;
        harnesses: { claude_code: { model: string | null; slots: number } };
      };
    }>
  )[0]!.config;
  expect(config.jev.thresholds.auto).toBe(0.9);
  expect(config.budgets.daily_usd).toBe(75);
  expect(config.budgets.per_work_item_usd).toBeNull();
  expect(config.checks).not.toHaveProperty('max_diff_lines');
  expect(config.harnesses.claude_code.model).toBe('claude-haiku-5-5');
  expect(config.harnesses.claude_code.slots).toBe(10);

  // Re-verify goes through the verify job and comes back verified.
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Project and bindings' })
    .click();
  await page.getByTestId('binding-github').getByRole('button', { name: 'Re-verify' }).click();
  await expect(page.getByTestId('binding-github')).toContainText('Verified');
});

test('sets up the Feishu channel, people, and the learning, watching and autonomy policies', async () => {
  await nav('Settings');
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Feishu', exact: true })
    .click();
  // The fake stack has no FACTORY_FEISHU_CLI, so Settings says the bot is missing.
  await expect(page.getByTestId('feishu-bot')).toHaveText('No bot on this factory');

  await page.getByLabel('Use Feishu for this project').check();
  await expect(page.getByText('Needed to post anything.')).toBeVisible();
  await page.getByTestId('feishu-chat').fill('oc_bad-id');
  await expect(page.getByText('Starts with oc_, letters and digits only.')).toBeVisible();
  await page.getByTestId('feishu-chat').fill('oc_a1b2c3');
  await page.locator('#feishu').getByRole('button', { name: 'Add person' }).click();
  const person = page.getByTestId('feishu-person');
  await person.getByLabel('Open id').fill('ou_alice1');
  await person.getByLabel('Name').fill('Alice');
  await page.getByLabel('That, and every plan').check();
  await page.getByLabel('A message to the bot can open an issue').uncheck();

  // Docs/decisions/0060: one person, every channel.
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'People', exact: true })
    .click();
  await page.locator('#people').getByRole('button', { name: 'Add person' }).click();
  const linked = page.getByTestId('person');
  await expect(linked.getByText('A name is needed.')).toBeVisible();
  await linked.getByPlaceholder('Alice', { exact: true }).fill('Alice Wong');
  await linked.getByLabel('GitHub login').fill('alice');
  await linked.getByLabel('Feishu open id').fill('ou_alice1');
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Policies and budgets' })
    .click();

  await page.getByLabel('Remember what people decide for later work').uncheck();
  await page.getByLabel('Watch the default branch').check();
  await page.getByLabel('Propose follow-ups').check();
  await page.getByLabel('Remind after (hours, 0 = never)').fill('48');
  await page.getByTestId('autonomy-docs').check();
  await page.getByTestId('autonomy-bug').check();
  await page.getByLabel('Largest size').selectOption('M');
  await page.getByLabel('Approved pull requests needed').fill('5');

  await page.getByTestId('settings-save').click();
  await expect(page.getByText('Settings saved; new runs use them')).toBeVisible();
  await expect(page.getByTestId('settings-save')).toBeDisabled();

  type Saved = {
    config: {
      channels: { feishu: Record<string, unknown> };
      people: Array<Record<string, string>>;
      policies: {
        propose_follow_ups: boolean;
        reminders: { after_hours: number; max: number };
        learn_preferences: boolean;
        watch_default_branch: boolean;
        autonomy: { kinds: string[]; max_size: string; earn_after: number };
      };
    };
  };
  const projects = (await page.evaluate(async () => (await fetch('/api/projects')).json())) as Saved[];
  const config = projects[0]!.config;
  expect(config.channels.feishu).toEqual({
    enabled: true,
    chat_id: 'oc_a1b2c3',
    bot_open_id: '',
    allowed: [{ id: 'ou_alice1', name: 'Alice' }],
    intake: false,
    forward: 'all',
  });
  expect(config.people).toEqual([{ name: 'Alice Wong', github: 'alice', feishu: 'ou_alice1' }]);
  expect(config.policies.propose_follow_ups).toBe(true);
  expect(config.policies.reminders).toMatchObject({ after_hours: 48, max: 2 });
  expect(config.policies.learn_preferences).toBe(false);
  expect(config.policies.watch_default_branch).toBe(true);
  // In the order of the list, whatever order they were ticked in.
  expect(config.policies.autonomy).toEqual({ kinds: ['bug', 'docs'], max_size: 'M', earn_after: 5 });

  // The saved values survive a reload.
  await page.reload();
  await nav('Settings');
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Feishu', exact: true })
    .click();
  await expect(page.getByTestId('feishu-chat')).toHaveValue('oc_a1b2c3');
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Policies and budgets' })
    .click();
  await expect(page.getByTestId('autonomy-docs')).toBeChecked();
});
