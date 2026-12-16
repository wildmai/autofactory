import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { greetFiles, report } from './helpers';
import { edgeTest, featurePlan, startStack, turns } from './pdca';

it('finishes meaningful work and checking with zero cost references, then schedules another issue', async () => {
  const stack = await startStack(
    mkdtempSync(join(tmpdir(), 'budget-observation-')),
    [],
    {
      turns: [
        { when: { prompt_includes: '## Investigations you asked for' }, times: 2, report: featurePlan() },
        {
          // Docs/decisions/0115: a pre-plan investigation is an output with no tasks and no no-change conclusion.
          ...turns.plan({
            ...featurePlan(),
            tasks: [],
            investigate: { role: 'tester', request: 'Check the existing node tests before planning.' },
          }),
          times: 2,
        },
        {
          when: { prompt_includes: '# Investigation for' },
          times: 2,
          report: report({ summary: 'Existing tests establish the baseline.', files_changed: [] }),
          cost_usd: 0,
        },
        { ...turns.task('be', greetFiles), times: 2 },
        { ...turns.task('qa', edgeTest), times: 2 },
        { ...turns.review('rv'), times: 2 },
        {
          when: { prompt_includes: '# Check ' },
          times: 2,
          report: {
            status: 'done',
            summary: 'The integrated behavior passes.',
            files_changed: [],
            commands_run: [],
            acceptance: [{ id: 'ISSUE', met: true, evidence: 'greet test passes' }],
            open_questions: [],
            risks: [],
            follow_ups: [],
            wait: null,
            findings: [],
          },
        },
      ],
    },
    {
      budgets: { per_work_item_usd: 0, daily_usd: 0, per_work_item_minutes: 1 },
      policies: { checker: true },
    },
  );
  try {
    const roles = (await stack.app.request('GET', '/api/roles')).json as Array<{
      id: string;
      current: { spec: { budget: object }; prompt: string };
    }>;
    for (const role of roles) {
      const draft = await stack.app.request('POST', `/api/roles/${role.id}/versions`, {
        spec: { ...role.current.spec, budget: { ...role.current.spec.budget, max_cost_usd: 0.0001 } },
        prompt: role.current.prompt,
        note: 'H00 low cost reference regression',
      });
      expect(draft.status).toBe(201);
      const version = (draft.json as { version: number }).version;
      expect(
        (await stack.app.request('POST', `/api/roles/${role.id}/versions/${version}/publish`)).status,
      ).toBe(200);
    }
    let recordedSpend = 0;
    for (const title of ['First low-reference issue', 'Second low-reference issue']) {
      const issue = await stack.openIssue(title);
      await stack.reach(issue.externalKey, 'awaiting_approval', 90_000);
      const detail = await stack.detail(issue.externalKey);
      expect(detail.item.budgetUsd).toBe('0.0000');
      expect(detail.runs.map((r) => r.roleId)).toEqual(
        expect.arrayContaining(['supervisor', 'backend', 'tester', 'reviewer', 'checker']),
      );
      expect(detail.runs.every((r) => !r.argv.includes('--max-budget-usd'))).toBe(true);
      expect(detail.runs).toEqual(
        expect.arrayContaining([expect.objectContaining({ roleId: 'tester', taskId: null, kind: 'worker' })]),
      );
      expect(detail.decisions.some((d) => ['R1', 'R15', 'R2I'].includes(d.ruleId ?? ''))).toBe(false);
      const metrics = (await stack.app.request('GET', `/api/metrics?project=${stack.projectId}`)).json as {
        spendToday: number;
      };
      expect(metrics.spendToday).toBeGreaterThan(recordedSpend);
      recordedSpend = metrics.spendToday;
    }
  } finally {
    await stack.stop();
  }
}, 180_000);

it('recovers a Codex attempt with unknown price and continues with new evidence', async () => {
  const plan = featurePlan();
  plan.tasks[0]!.harness = 'codex';
  const stack = await startStack(
    mkdtempSync(join(tmpdir(), 'budget-codex-')),
    [],
    {
      turns: [
        turns.plan(plan),
        { when: { prompt_includes: '# Task be:' }, is_error: true, cost_usd: 0 },
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    },
    { budgets: { daily_usd: 0.0001, per_work_item_usd: 0.0001 } },
  );
  try {
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const detail = await stack.detail(issue.externalKey);
    const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
      runs: Array<{ roleId: string; harness: string; usage: { cost_known: boolean } | null }>;
    };
    const codex = response.runs.filter((run) => run.roleId === 'backend');
    expect(codex).toHaveLength(2);
    expect(codex.every((run) => run.harness === 'codex' && run.usage?.cost_known === false)).toBe(true);
    expect(detail.decisions.some((d) => d.ruleId === 'R2')).toBe(true);
    expect(detail.decisions.some((d) => ['R1', 'R15', 'R2I'].includes(d.ruleId ?? ''))).toBe(false);
  } finally {
    await stack.stop();
  }
});
