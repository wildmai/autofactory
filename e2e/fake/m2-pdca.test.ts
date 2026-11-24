// M2 acceptance (section 17), fake mode: Jev judgments (fake Jev), supervisor runs and worker runs through the
// fake harness, Act rules R1–R13. Scenarios: accept on cycle 1, rework then accept, wrong plan then replan,
// low confidence then human, budget exceeded.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq, runs } from '@factory/db';
import type { FakeScenario } from '@factory/fake-harness';
import { type FakeJev, type FakeJevRule, choice } from '@factory/fake-jev';
import { type TestApp, waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, remoteFile, report, workItemState } from './helpers';
import {
  CLASSES,
  KINDS,
  type Stack,
  brokenGreet,
  edgeTest,
  featurePlan,
  plan,
  startStack,
  turns,
} from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-m2-'));
let stack: Stack | null = null;
let app: TestApp | null = null;
let jev: FakeJev | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
  app = null;
  jev = null;
});

async function start(rules: FakeJevRule[], scenario: FakeScenario, over: Record<string, unknown> = {}) {
  stack = await startStack(scratch, rules, scenario, over);
  app = stack.app;
  jev = stack.jev;
  return stack;
}
const openIssue = (_bindingId: string, title?: string) => stack!.openIssue(title);
const detail = (_projectId: string, key: string) => stack!.detail(key);
const reach = (_projectId: string, key: string, state: string, timeoutMs?: number) =>
  stack!.reach(key, state, timeoutMs);
/** The supervisor's answer to a recover briefing (docs/decisions/0022). */
const recover = (d: {
  action: string;
  reason: string;
  rework_instructions?: string;
  question_for_human?: string;
}) => ({
  when: { prompt_includes: 'Mode: recover' },
  report: { rework_instructions: null, question_for_human: null, investigate: null, ...d },
});
/** Escalations wait for a person, as before 0022. */

describe('M2 triage, supervisor and PDCA (fake)', () => {
  it('waits out a usage limit and runs the task again, without a crash retry or escalation (0019)', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 4;
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        { when: { prompt_includes: '# Task be:' }, usage_limit: { resets_at: resetsAt } },
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state])).toEqual([
      ['be', 'accepted'],
      ['qa', 'accepted'],
      ['rv', 'accepted'],
    ]);
    expect(d.decisions.map((x) => x.ruleId)).toContain('R2L');
    expect(d.decisions.some((x) => x.action === 'escalate')).toBe(false);
    const be = await app!.ctx.db
      .select()
      .from(runs)
      .where(eq(runs.roleId, 'backend'))
      .orderBy(asc(runs.startedAt));
    expect(be.map((r) => [r.status, r.error?.slice(0, 11) ?? null])).toEqual([
      ['failed', 'usage_limit'],
      ['succeeded', null],
    ]);
    expect(be[1]!.startedAt!.getTime()).toBeGreaterThanOrEqual(resetsAt * 1000);
  });

  it("judges a reviewer's report against the change it reviewed, not its own empty diff (0031)", async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');
    const states = jev!.requests
      .filter((r) => r.checkpoint === 'check.acceptance')
      .map(
        (r) =>
          r.state as { request?: string; task: { key: string }; diff?: { stat: string; files: string[] } },
      );
    const rv = states.find((s) => s.task.key === 'rv' && s.request === 'report_consistent')!;
    expect(rv.diff!.files).toEqual(expect.arrayContaining(['src/greet.js', 'tests/greet.test.js']));
    expect(rv.diff!.stat).toContain('src/greet.js');
    // A writing task is still judged against its own diff.
    const be = states.find((s) => s.task.key === 'be' && s.request === 'report_consistent')!;
    expect(be.diff!.stat).toContain('src/greet.js');
  });

  it('settles when a replan keeps only accepted tasks', async () => {
    // A valid plan with a second developer task, dc, that the tester and reviewer wait for; dc crashes.
    const [be, qa, rv] = featurePlan().tasks;
    const withDocs = plan([
      be!,
      { key: 'dc', role: 'backend', title: 'Write docs', depends_on: [], allowed_paths: ['docs/**'] },
      { ...qa!, depends_on: ['be', 'dc'] },
      { ...rv!, depends_on: ['be', 'qa', 'dc'] },
    ]);
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(withDocs),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
        // A crash that costs nothing: retried once, then R15 stops it for a person (0063), since the budget could not.
        { when: { prompt_includes: '# Task dc:' }, is_error: true, exit_code: 1, cost_usd: 0 },
        turns.replan(featurePlan()),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');
    const { item, decisions, tasks } = await detail(projectId, issue.externalKey);
    const dc = tasks.find((t) => t.key === 'dc')!;
    expect(decisions.filter((x) => x.taskId === dc.id).map((x) => [x.ruleId, x.action])).toEqual([
      ['R2', 'retry'],
      ['R15', 'escalate'],
    ]);
    await app!.request('POST', `/api/work-items/${item.id}/commands`, {
      command: 'replan',
      note: 'Drop the docs task.',
    });
    await reach(projectId, issue.externalKey, 'awaiting_approval');
    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state])).toEqual([
      ['be', 'accepted'],
      ['qa', 'accepted'],
      ['rv', 'accepted'],
    ]);
  });

  it('stops a task once its agent has spent its quota for the task, and waits for a person (0064)', async () => {
    const { projectId, bindingId } = await start(
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          { when: { prompt_includes: '# Task be:' }, is_error: true, exit_code: 1, cost_usd: 0.02 },
        ],
      },
      { budgets: { per_work_item_usd: 'unlimited', daily_usd: 'unlimited' } },
    );
    type Role = { current: { spec: { budget: object }; prompt: string } };
    const backend = (await app!.request('GET', '/api/roles')).json as Array<Role & { id: string }>;
    const be = backend.find((r) => r.id === 'backend')!;
    const draft = await app!.request('POST', '/api/roles/backend/versions', {
      spec: { ...be.current.spec, budget: { ...be.current.spec.budget, max_cost_usd: 0.05 } },
      prompt: be.current.prompt,
      note: 'a small quota',
    });
    const v = (draft.json as { version: number }).version;
    expect((await app!.request('POST', `/api/roles/backend/versions/${v}/publish`)).status).toBe(200);

    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');
    const d = await detail(projectId, issue.externalKey);
    // The crashes were retried with no count limit, until the backend agent had spent its $0.05 on the task.
    expect(d.decisions.filter((x) => x.ruleId === 'R2').length).toBeGreaterThan(1);
    expect(d.decisions.at(-1)).toMatchObject({ ruleId: 'R1', action: 'escalate' });
    expect(d.decisions.at(-1)!.reason).toContain('backend agent has spent');
    // The work item itself has no budget: unlimited is stored as null.
    expect(d.item.budgetUsd).toBeNull();
  });

  it('a person approves an escalated task: its work merges and the rest of the plan runs (0021)', async () => {
    const { remote, projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles, {
          status: 'blocked',
          open_questions: ['Should greet trim the name?'],
        }),
        // Every escalation goes to the supervisor first (0063: no recovery limit); this one gives up.
        recover({ action: 'escalate', reason: 'Only a person can say.' }),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');
    const { item } = await detail(projectId, issue.externalKey);
    const res = await app!.request('POST', `/api/work-items/${item.id}/commands`, { command: 'approve' });
    expect(res.status).toBe(200);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state])).toEqual([
      ['be', 'accepted'],
      ['qa', 'accepted'],
      ['rv', 'accepted'],
    ]);
    expect(d.decisions.map((x) => [x.ruleId, x.action, x.decidedBy])).toEqual([
      ['R14', 'escalate', 'supervisor'],
      ['human_approve', 'accept', 'human'],
      ['R5', 'accept', 'rule'],
      ['R5', 'accept', 'rule'],
    ]);
    // The approved task's commits reached the integration branch, next to the later tasks' work.
    expect(remoteFile(remote, 'factory/gh-1', 'src/greet.js')).toContain('Hello');
    expect(remoteFile(remote, 'factory/gh-1', 'tests/greet-edge.test.js')).toContain('empty name');
    await waitFor(
      async () =>
        app!.tracker
          .commentsOn(issue.externalId)
          .some((c) => c.body.includes('2 of 3 tasks passed') && c.body.includes('A person accepted `be`')),
      { what: 'approval comment naming the human-accepted task' },
    );
  });

  it('refuses /factory approve when the escalated task failed, and stays escalated (0021)', async () => {
    // Docs/decisions/0063: a crash is retried with no count limit; each one costs, so the budget ends it (R1).
    const { projectId, bindingId } = await start(
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          { when: { prompt_includes: '# Task be:' }, is_error: true, exit_code: 1, cost_usd: 0.02 },
        ],
      },
      { budgets: { per_work_item_usd: 0.07 } },
    );
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');
    const rules = (await detail(projectId, issue.externalKey)).decisions.map((x) => x.ruleId);
    expect(rules.filter((r) => r === 'R2').length).toBeGreaterThan(1);
    expect(rules.at(-1)).toBe('R1');
    const { item } = await detail(projectId, issue.externalKey);
    const res = await app!.request('POST', `/api/work-items/${item.id}/commands`, { command: 'approve' });
    expect(res.status).toBe(409);
    expect((res.json as { error: string }).error).toContain('cannot be accepted (`be`)');
    const d = await detail(projectId, issue.externalKey);
    expect(d.item.state).toBe('escalated');
    expect(d.tasks.find((t) => t.key === 'be')?.state).toBe('escalated');
  });

  it('recovers from a blocked task: the supervisor answers its question and the plan finishes (0022)', async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles, { status: 'blocked', open_questions: ['Should greet trim the name?'] }),
        recover({
          action: 'rework',
          reason: 'Best practice answers this.',
          rework_instructions: 'Do not trim.',
        }),
        // Only matches when the rework prompt carries the supervisor's instructions.
        { ...turns.task('be', greetFiles), when: { prompt_includes: 'Instructions: Do not trim.' } },
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 2],
      ['qa', 'accepted', 1],
      ['rv', 'accepted', 1],
    ]);
    expect(d.decisions.map((x) => [x.ruleId, x.action, x.decidedBy])).toEqual([
      ['R14', 'rework', 'supervisor'],
      ['R5', 'accept', 'rule'],
      ['R5', 'accept', 'rule'],
      ['R5', 'accept', 'rule'],
    ]);
    expect(app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('needs a person'))).toBe(
      false,
    );
  });

  it('tells the next cycle which tool calls were refused (0023)', async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task(
          'be',
          greetFiles,
          { status: 'blocked', open_questions: ['I could not run node -e to check the output.'] },
          { permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'node -e "check()"' } }] },
        ),
        recover({
          action: 'rework',
          reason: 'Check it another way.',
          rework_instructions: 'Use the test runner.',
        }),
        {
          ...turns.task('be', greetFiles),
          when: { prompt_includes: 'These tool calls were refused last cycle:\n- Bash: node -e "check()"' },
        },
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');
    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.find((t) => t.key === 'be')).toMatchObject({ state: 'accepted', cycle: 2 });
  });

  it('asks the console about refused tool calls; Allow publishes the rule for the role (0037)', async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task(
          'be',
          greetFiles,
          {},
          {
            permission_denials: [
              { tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' } },
              { tool_name: 'Bash', tool_input: { command: 'git push --force' } },
              { tool_name: 'mcp__docs__search', tool_input: { q: 'greet' } },
              { tool_name: 'Glob', tool_input: { pattern: '~\\.factory\\runs\\**' } },
            ],
          },
        ),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');
    type Req = { role: string; rule: string; count: number; taskKey: string; blockedBy: string[] };
    const pending = async () =>
      (await app!.request('GET', `/api/tool-requests?project=${projectId}`)).json as Req[];
    expect(
      (await pending()).map((r) => ({ ...r, lastAt: undefined, detail: undefined, roleName: undefined })),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'backend',
          rule: 'Bash(git push:*)',
          tool: 'Bash',
          count: 2,
          itemKey: issue.externalKey,
          taskKey: 'be',
          blockedBy: ['Bash(git push:*)'],
        }),
        expect.objectContaining({
          role: 'backend',
          rule: 'mcp__docs__search',
          count: 1,
          blockedBy: [],
          allowedByRole: false,
        }),
        // The role allows Glob: the refusal came from outside the factory's rules, and Allow would change nothing.
        expect.objectContaining({ role: 'backend', rule: 'Glob', blockedBy: [], allowedByRole: true }),
      ]),
    );

    // A draft someone is editing stays the newest version, with the rule too.
    type Role = {
      id: string;
      currentVersion: number;
      current: { spec: { tools: { allow: string[]; deny: string[] } }; prompt: string };
    };
    const backend = async () =>
      ((await app!.request('GET', '/api/roles')).json as Role[]).find((r) => r.id === 'backend')!;
    const before = await backend();
    await app!.request('POST', '/api/roles/backend/versions', {
      spec: before.current.spec,
      prompt: 'draft prompt',
      note: 'my draft',
    });
    const allowed = await app!.request('POST', '/api/roles/backend/allow-tool', {
      projectId,
      rule: 'Bash(git push:*)',
    });
    expect(allowed.json).toEqual({ version: before.currentVersion + 1, removedDeny: ['Bash(git push:*)'] });
    const after = await backend();
    expect(after.currentVersion).toBe(before.currentVersion + 1);
    expect(after.current.spec.tools.deny).not.toContain('Bash(git push:*)');
    expect(after.current.prompt).toBe(before.current.prompt);
    const versions = (await app!.request('GET', '/api/roles/backend/versions')).json as Array<{
      version: number;
      published: boolean;
      prompt: string;
      spec: { tools: { deny: string[] } };
    }>;
    expect(versions[0]).toMatchObject({
      version: before.currentVersion + 2,
      published: false,
      prompt: 'draft prompt',
    });
    expect(versions[0]!.spec.tools.deny).not.toContain('Bash(git push:*)');

    expect(
      (
        await app!.request('POST', '/api/roles/backend/dismiss-tool', {
          projectId,
          rule: 'mcp__docs__search',
        })
      ).json,
    ).toEqual({ dismissed: true });
    await app!.request('POST', '/api/roles/backend/dismiss-tool', { projectId, rule: 'Glob' });
    expect(await pending()).toEqual([]);
    expect(
      (await app!.request('POST', '/api/roles/backend/allow-tool', { projectId, rule: 'a, b' })).status,
    ).toBe(400);
  });

  it('escalates when the recovery has a question only the author can answer (0022)', async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles, { status: 'blocked', open_questions: ['Which greeting?'] }),
        recover({
          action: 'escalate',
          reason: 'The issue does not say which greeting the product uses.',
          question_for_human: 'Should it say Hello or Hi?',
        }),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');
    const d = await detail(projectId, issue.externalKey);
    expect(d.decisions.at(-1)).toMatchObject({ ruleId: 'R14', action: 'escalate', decidedBy: 'supervisor' });
    await waitFor(
      async () =>
        app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('Should it say Hello or Hi?')),
      { what: 'escalation comment with the question' },
    );
  });

  it('recovers as often as it takes: no recovery limit (0063)', async () => {
    const blocked = turns.task('be', greetFiles, { status: 'blocked', open_questions: ['Trim?'] });
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        { ...blocked, times: 4 },
        {
          ...recover({ action: 'rework', reason: 'Try again.', rework_instructions: 'Decide it yourself.' }),
          times: 4,
        },
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');
    const d = await detail(projectId, issue.externalKey);
    expect(d.decisions.map((x) => [x.ruleId, x.action])).toEqual([
      ['R14', 'rework'],
      ['R14', 'rework'],
      ['R14', 'rework'],
      ['R14', 'rework'],
      ['R5', 'accept'],
      ['R5', 'accept'],
      ['R5', 'accept'],
    ]);
    expect(d.tasks.find((t) => t.key === 'be')).toMatchObject({ state: 'accepted', cycle: 5 });
  });

  it('accepts every task on cycle 1 and opens a ready PR', async () => {
    const { remote, projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.item.kind).toBe('feature');
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 1],
      ['qa', 'accepted', 1],
      ['rv', 'accepted', 1],
    ]);
    expect(d.decisions.every((x) => x.ruleId === 'R5' && x.action === 'accept')).toBe(true);
    // Triage and acceptance went through Jev; the plan came from a supervisor run.
    expect(d.judgments.some((j) => j.checkpoint === 'intake.triage' && j.source === 'jev')).toBe(true);
    expect(d.judgments.filter((j) => j.checkpoint === 'check.acceptance').length).toBeGreaterThanOrEqual(6);
    expect(d.runs.some((r) => r.kind === 'supervisor' && r.status === 'succeeded')).toBe(true);
    expect(d.runs.find((r) => r.roleId === 'reviewer')?.harness).toBe('claude_code');
    expect(jev!.requests.some((r) => r.checkpoint === 'intake.triage')).toBe(true);

    expect(remoteFile(remote, 'factory/gh-1', 'tests/greet-edge.test.js')).toContain('empty name');
    await waitFor(async () => app!.tracker.prs.size === 1 && ![...app!.tracker.prs.values()][0]!.draft, {
      what: 'ready PR',
    });
  });

  it('merges the PR itself and finishes the item when auto_merge is on (0024)', async () => {
    const { projectId, bindingId } = await start(
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
        ],
      },
      { policies: { auto_merge: true } },
    );
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'done');
    await waitFor(async () => [...app!.tracker.prs.values()].some((p) => p.merged && !p.draft), {
      what: 'merged PR',
    });
    await waitFor(
      async () =>
        app!.tracker
          .commentsOn(issue.externalId)
          .some((c) => c.body.includes('the factory is merging the pull request')),
      { what: 'auto-merge comment' },
    );
  });

  it('reworks a failing cycle with the check output, then accepts', async () => {
    const { projectId, bindingId } = await start([], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', brokenGreet),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.tasks.find((t) => t.key === 'be')).toMatchObject({ state: 'accepted', cycle: 2 });
    expect(d.decisions.map((x) => x.ruleId)).toEqual(['R9', 'R5', 'R5', 'R5']);
    expect(d.judgments.some((j) => j.checkpoint === 'act.failure_class')).toBe(true);
  });

  it('replans when the failure class says the plan is wrong', async () => {
    const { projectId, bindingId } = await start(
      [{ checkpoint: 'act.failure_class', answers: { class: choice(CLASSES, 'wrong_plan', 0.9) } }],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.replan(featurePlan('2')),
          turns.task('be', brokenGreet),
          turns.task('be2', greetFiles),
          turns.task('qa2', edgeTest),
          turns.review('rv2'),
        ],
      },
    );
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.plan?.version).toBe(2);
    expect(d.tasks.map((t) => [t.key, t.state])).toEqual([
      ['be2', 'accepted'],
      ['qa2', 'accepted'],
      ['rv2', 'accepted'],
    ]);
    expect(d.decisions[0]).toMatchObject({ ruleId: 'R10', action: 'replan' });
    expect(d.runs.filter((r) => r.kind === 'supervisor').length).toBeGreaterThanOrEqual(2);
  });

  it('keeps an accepted task that the replan lists again instead of running it twice', async () => {
    const failingEdge = {
      'tests/greet-edge.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from '../src/greet.js';\ntest('empty name', () => assert.equal(greet(''), 'Hello!'));\n",
    };
    const v2 = plan([
      {
        key: 'be',
        role: 'backend',
        title: 'Implement greet()',
        depends_on: [],
        allowed_paths: ['src/**', 'tests/**'],
      },
      {
        key: 'qa2',
        role: 'tester',
        title: 'Test greet() edge cases',
        depends_on: ['be'],
        allowed_paths: ['tests/**'],
      },
      {
        key: 'rv2',
        role: 'reviewer',
        title: 'Review the change',
        depends_on: ['be', 'qa2'],
        allowed_paths: [],
      },
    ]);
    const { projectId, bindingId } = await start(
      [{ checkpoint: 'act.failure_class', answers: { class: choice(CLASSES, 'wrong_plan', 0.9) } }],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.replan(v2),
          turns.task('be', greetFiles),
          turns.task('qa', failingEdge),
          turns.task('qa2', edgeTest),
          turns.review('rv2'),
        ],
      },
    );
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'awaiting_approval');

    const d = await detail(projectId, issue.externalKey);
    expect(d.plan?.version).toBe(2);
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 1],
      ['qa2', 'accepted', 1],
      ['rv2', 'accepted', 1],
    ]);
    expect(d.runs.filter((r) => r.roleId === 'backend')).toHaveLength(1);
    expect(d.decisions.map((x) => `${x.action}:${x.ruleId}`)).toContain('replan:R10');
  });

  it('asks a person when triage confidence is low, and continues after /factory type', async () => {
    const { projectId, bindingId } = await start(
      [
        {
          checkpoint: 'intake.triage',
          times: 1,
          answers: { kind: choice(KINDS, 'feature', 0.3), high_risk: { noul: 0.05 } },
        },
      ],
      {
        turns: [
          turns.plan(
            plan([
              {
                key: 'qa',
                role: 'tester',
                title: 'Reproduce with a failing test',
                depends_on: [],
                allowed_paths: ['tests/**'],
              },
              {
                key: 'be',
                role: 'backend',
                title: 'Fix greet()',
                depends_on: ['qa'],
                allowed_paths: ['src/**', 'tests/**'],
              },
              {
                key: 'rv',
                role: 'reviewer',
                title: 'Review the fix',
                depends_on: ['qa', 'be'],
                allowed_paths: [],
              },
            ]),
          ),
          turns.task('qa', edgeTest, {}, { sleep_ms: 1500 }),
        ],
      },
    );
    const issue = await openIssue(bindingId, 'greet is wrong');
    await reach(projectId, issue.externalKey, 'awaiting_human');
    await waitFor(
      async () => app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('/factory type')),
      { what: 'ask-type comment' },
    );

    // A person without write access is refused; a writer's command is applied and acknowledged.
    app!.tracker.comment(issue.externalId, '/factory type bug', 'mallory');
    app!.tracker.comment(issue.externalId, 'It is a bug.\n/factory type bug', 'alice');
    await app!.request('POST', `/api/bindings/${bindingId}/reconcile`);
    await waitFor(
      async () =>
        ['in_progress', 'planning'].includes((await workItemState(app!, projectId, issue.externalKey)) ?? ''),
      {
        what: 'planning after /factory type',
      },
    );
    await waitFor(
      async () => {
        const bodies = app!.tracker.commentsOn(issue.externalId).map((c) => c.body);
        return (
          bodies.some((b) => b.includes('ran `/factory type bug` for @alice')) &&
          bodies.some((b) => b.includes('did not run `/factory type bug`'))
        );
      },
      { what: 'command acknowledgements' },
    );
    await reach(projectId, issue.externalKey, 'in_progress');
    const d = await detail(projectId, issue.externalKey);
    expect(d.item.kind).toBe('bug');

    // The console sends the same commands: stop cancels the item and its runs.
    const stop = await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'stop' });
    expect(stop.status).toBe(200);
    await reach(projectId, issue.externalKey, 'cancelled');
    const again = await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'resume' });
    expect(again.status).toBe(409);
  });

  it('lets the supervisor triage the middle band, then answers a question without a PR', async () => {
    const { projectId, bindingId } = await start(
      [
        {
          checkpoint: 'intake.triage',
          answers: { kind: choice(KINDS, 'feature', 0.65), high_risk: { noul: 0.05 } },
        },
      ],
      {
        turns: [
          {
            when: { prompt_includes: 'Mode: triage' },
            report: {
              kind: { value: 'question', level: 'high' },
              readiness: { value: 4, level: 'high' },
              size: { value: 'XS', level: 'medium' },
              high_risk: { value: false, level: 'high' },
              areas: [],
              duplicate_of: null,
              rationale: 'The issue asks how greeting works; nothing to change.',
            },
          },
          turns.plan(
            plan([
              {
                key: 'an',
                role: 'analyst',
                title: 'Answer the question',
                depends_on: [],
                allowed_paths: [],
              },
            ]),
          ),
          turns.task(
            'an',
            {},
            {},
            { report_raw: 'greet() does not exist yet; src/math.js only exports add().' },
          ),
          {
            when: { resume: true, prompt_includes: 'Previous answer text, supplied as evidence only' },
            report: report({ summary: 'greet() does not exist yet; src/math.js only exports add().' }),
          },
        ],
      },
    );
    const issue = await openIssue(bindingId, 'How does greeting work?');
    await reach(projectId, issue.externalKey, 'done');

    const d = await detail(projectId, issue.externalKey);
    expect(d.item.kind).toBe('question');
    expect(d.runs.filter((r) => r.kind === 'supervisor').length).toBe(2);
    expect(d.runs.filter((r) => r.kind === 'worker').map((r) => r.status)).toEqual(['succeeded']);
    const answerChecks = jev!.requests
      .map((r) => r.state as { checkpoint: string; answer_only?: boolean })
      .filter((state) => state.checkpoint === 'check.acceptance');
    expect(answerChecks.length).toBeGreaterThanOrEqual(2);
    expect(answerChecks.every((state) => state.answer_only === true)).toBe(true);
    await waitFor(
      async () =>
        app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('only exports add()')),
      { what: 'answer comment' },
    );
    expect(app!.tracker.prs.size).toBe(0);
  });

  it('asks clarifying questions when readiness is low, and triages again after a reply', async () => {
    const { projectId, bindingId } = await start(
      [
        {
          checkpoint: 'intake.triage',
          times: 1,
          answers: {
            readiness: { score: 1, probabilities: [0.1, 0.8, 0.05, 0.03, 0.02] },
            high_risk: { noul: 0.05 },
          },
        },
      ],
      {
        turns: [
          {
            when: { prompt_includes: 'Mode: clarify' },
            report: report({
              summary: 'The expected output format is not stated.',
              files_changed: [],
              acceptance: [],
              open_questions: ['What should greet() return for an empty name?', 'Is the greeting localized?'],
            }),
          },
          turns.plan(featurePlan()),
          turns.task('be', greetFiles, {}, { sleep_ms: 1500 }),
        ],
      },
    );
    const issue = await openIssue(bindingId, 'Greeting');
    await reach(projectId, issue.externalKey, 'needs_info');
    await waitFor(
      async () => app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('localized?')),
      { what: 'clarifying questions' },
    );
    app!.tracker.comment(issue.externalId, 'Return "Hello, <name>!"; no localization.', 'alice');
    await app!.request('POST', `/api/bindings/${bindingId}/reconcile`);
    await reach(projectId, issue.externalKey, 'in_progress');
    const d = await detail(projectId, issue.externalKey);
    expect(d.runs.some((r) => r.roleId === 'analyst' && r.status === 'succeeded')).toBe(true);
    expect(jev!.requests.filter((r) => r.checkpoint === 'intake.triage').length).toBe(2);
    await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'stop' });
    await reach(projectId, issue.externalKey, 'cancelled');
  });

  it('asks once: after a reply that leaves the choices open, it plans with best practice (0018)', async () => {
    const vague = {
      checkpoint: 'intake.triage',
      times: 2,
      answers: {
        readiness: { score: 1, probabilities: [0.1, 0.8, 0.05, 0.03, 0.02] },
        high_risk: { noul: 0.05 },
      },
    };
    const specFirst = plan([
      {
        key: 'sp',
        role: 'analyst',
        title: 'Write the greeting spec',
        depends_on: [],
        allowed_paths: ['docs/**'],
      },
      {
        key: 'be',
        role: 'backend',
        title: 'Implement greet()',
        depends_on: ['sp'],
        allowed_paths: ['src/**', 'tests/**'],
      },
      { key: 'qa', role: 'tester', title: 'Test greet()', depends_on: ['be'], allowed_paths: ['tests/**'] },
      {
        key: 'rv',
        role: 'reviewer',
        title: 'Review the change',
        depends_on: ['be', 'qa'],
        allowed_paths: [],
      },
    ]);
    const { projectId, bindingId } = await start([vague], {
      turns: [
        {
          when: { prompt_includes: 'Mode: clarify' },
          report: report({
            summary: 'The output format is not stated.',
            files_changed: [],
            acceptance: [],
            open_questions: ['What should greet() return?'],
          }),
        },
        // Only a briefing that hands the open points to the planner matches.
        { when: { prompt_includes: 'Do not ask again' }, report: specFirst },
      ],
    });
    const issue = await openIssue(bindingId, 'Greeting');
    await reach(projectId, issue.externalKey, 'needs_info');
    app!.tracker.comment(issue.externalId, 'You decide; use best practice.', 'alice');
    await app!.request('POST', `/api/bindings/${bindingId}/reconcile`);
    await reach(projectId, issue.externalKey, 'in_progress');
    const d = await detail(projectId, issue.externalKey);
    const clarify = app!.tracker.commentsOn(issue.externalId).filter((c) => c.body.includes('step=clarify'));
    expect(clarify).toHaveLength(1);
    expect(jev!.requests.filter((r) => r.checkpoint === 'intake.triage').length).toBe(2);
    await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'stop' });
    await reach(projectId, issue.externalKey, 'cancelled');
  });

  it('escalates when a run pushes spend past the budget (R1)', async () => {
    const { projectId, bindingId } = await start(
      [],
      { turns: [turns.plan(featurePlan()), turns.task('be', greetFiles, {}, { cost_usd: 0.5 })] },
      { budgets: { per_work_item_usd: 0.2 } },
    );
    const issue = await openIssue(bindingId);
    await reach(projectId, issue.externalKey, 'escalated');

    const d = await detail(projectId, issue.externalKey);
    expect(d.decisions.at(-1)).toMatchObject({ ruleId: 'R1', action: 'escalate' });
    await waitFor(async () => app!.tracker.issues.get(issue.externalId)!.labels.includes('factory:blocked'), {
      what: 'blocked label',
    });
    expect(app!.tracker.commentsOn(issue.externalId).some((c) => c.body.includes('Budget'))).toBe(true);

    // Docs/decisions/0030: the run may spend only what was left, and the escalation says how to go on.
    const beRun = (d.runs as Array<{ id: string; roleId: string; argv: string[] }>).find(
      (r) => r.roleId === 'backend',
    )!;
    const cap = Number(beRun.argv[beRun.argv.indexOf('--max-budget-usd') + 1]);
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThanOrEqual(0.2);
    expect(d.decisions.at(-1)!.reason).toContain('/factory budget');

    // A retry with the budget spent would only escalate again, so it is refused with the way out.
    const early = await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'retry' });
    expect(early.status).toBe(409);
    expect((early.json as { error: string }).error).toContain('/factory budget');

    // Raising the budget from the console is recorded; it does not by itself restart work.
    const raised = await app!.request('POST', `/api/work-items/${d.item.id}/commands`, {
      command: 'budget',
      args: ['5'],
    });
    expect(raised.status).toBe(200);
    expect((await detail(projectId, issue.externalKey)).item.state).toBe('escalated');

    // Limits published for the role reach the pinned task's next run; its prompt and tools stay pinned.
    type Role = { id: string; current: { version: number; spec: { budget: object }; prompt: string } };
    const backend = ((await app!.request('GET', '/api/roles')).json as Role[]).find(
      (r) => r.id === 'backend',
    )!;
    const draft = await app!.request('POST', '/api/roles/backend/versions', {
      spec: {
        ...backend.current.spec,
        budget: { ...backend.current.spec.budget, max_cost_usd: 3 },
      },
      prompt: backend.current.prompt,
      note: 'more budget',
    });
    const v = (draft.json as { version: number }).version;
    expect((await app!.request('POST', `/api/roles/backend/versions/${v}/publish`)).status).toBe(200);

    const retried = await app!.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'retry' });
    expect(retried.status).toBe(200);
    const again = await waitFor(
      async () => {
        const runs = (await detail(projectId, issue.externalKey)).runs as Array<{
          id: string;
          roleId: string;
          roleVersion: number;
          argv: string[];
        }>;
        return (
          runs.find(
            (r) => r.roleId === 'backend' && r.argv.includes('--max-budget-usd') && r.id !== beRun.id,
          ) ?? null
        );
      },
      { what: 'second backend run' },
    );
    expect(again.roleVersion).toBe(backend.current.version);
    // Docs/decisions/0063: no turn limit; time and cost end a run.
    expect(again.argv).not.toContain('--max-turns');
    // Docs/decisions/0064: the role's $3 is its quota for the task, so the run gets what is left after the first $0.50.
    expect(Number(again.argv[again.argv.indexOf('--max-budget-usd') + 1])).toBe(2.5);
  });
});
