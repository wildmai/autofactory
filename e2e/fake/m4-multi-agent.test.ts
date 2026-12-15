// M4 acceptance (section 17), fake mode: a feature with frontend and backend tasks runs them at the same time on
// different harnesses and merges cleanly; the same scenario passes when the issue comes from Linear.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { events, and, checks, eq, tasks as taskRows } from '@factory/db';
import { waitFor } from '@factory/orchestrator/testing';
import { FakeTracker } from '@factory/trackers';
import { integrationBranch } from '@factory/workspace';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, remoteFile } from './helpers';
import { type Stack, edgeTest, plan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-m4-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const contract = {
  'docs/contracts/greet.md': '# greet\n\n`greet(name: string): string` returns `Hello, <name>!`.\n',
};
const page = { 'web/greet.html': '<!doctype html><title>Greet</title><p id="greeting"></p>\n' };
const contractReview = (summary: string, findings: object[] = [], sleepMs = 0) => ({
  when: { prompt_includes: 'Mode: contract alignment' },
  report: { verdict: findings.length ? 'request_changes' : 'approve', summary, findings },
  sleep_ms: sleepMs,
});

const parallelPlan = () =>
  plan([
    {
      key: 'ar',
      role: 'architect',
      title: 'Write the greet contract',
      depends_on: [],
      allowed_paths: ['docs/contracts/**'],
    },
    {
      key: 'fe',
      role: 'frontend',
      title: 'Greeting page',
      depends_on: ['ar'],
      allowed_paths: ['web/**'],
      // Every seed role runs on Claude Code (docs/decisions/0042); the plan names Codex for one task.
      harness: 'codex',
    },
    {
      key: 'be',
      role: 'backend',
      title: 'Implement greet()',
      depends_on: ['ar'],
      allowed_paths: ['src/**', 'tests/greet.test.js'],
    },
    {
      key: 'qa',
      role: 'tester',
      title: 'Edge cases',
      depends_on: ['fe', 'be'],
      allowed_paths: ['tests/greet-edge.test.js'],
    },
    { key: 'rv', role: 'reviewer', title: 'Review', depends_on: ['ar', 'fe', 'be', 'qa'], allowed_paths: [] },
  ]);

const parallelTurns = () => ({
  turns: [
    turns.plan(parallelPlan()),
    turns.task('ar', contract),
    contractReview('The return value matches the issue.'),
    turns.task('fe', page, {}, { sleep_ms: 2500 }),
    turns.task('be', greetFiles, {}, { sleep_ms: 2500 }),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

type Run = { roleId: string; harness: string; startedAt: string; endedAt: string; kind: string };

async function expectParallelRun(s: Stack, key: string) {
  await s.reach(key, 'awaiting_approval', 180_000);
  const d = await s.detail(key);
  expect(d.tasks.map((t) => [t.key, t.state])).toEqual([
    ['ar', 'accepted'],
    ['fe', 'accepted'],
    ['be', 'accepted'],
    ['qa', 'accepted'],
    ['rv', 'accepted'],
  ]);
  const runs = d.runs as unknown as Run[];
  const fe = runs.find((r) => r.roleId === 'frontend')!;
  const be = runs.find((r) => r.roleId === 'backend')!;
  expect([fe.harness, be.harness]).toEqual(['codex', 'claude_code']);
  // The two runs overlapped in time.
  expect(Date.parse(fe.startedAt)).toBeLessThan(Date.parse(be.endedAt));
  expect(Date.parse(be.startedAt)).toBeLessThan(Date.parse(fe.endedAt));
  // The reviewer runs on its role's harness (docs/decisions/0042).
  expect(runs.find((r) => r.roleId === 'reviewer')!.harness).toBe('claude_code');
  // Everything merged into the integration branch.
  const branch = integrationBranch(key);
  expect(remoteFile(s.remote, branch, 'web/greet.html')).toContain('greeting');
  expect(remoteFile(s.remote, branch, 'src/greet.js')).toContain('Hello');
  expect(remoteFile(s.remote, branch, 'docs/contracts/greet.md')).toContain('greet(name');
  return d;
}

describe('M4 multi-agent, Codex and Linear (fake)', () => {
  it.each([
    [false, 'claude_code'],
    [true, 'claude_code'],
    [false, 'codex'],
  ] as const)(
    'reviews the complete large contract and retries its gate without rewriting an unchanged candidate (dirty %s, reviewer %s)',
    async (dirty, reviewerHarness) => {
      const large =
        '# Contract\n\n' +
        'Context for the agreement.\n'.repeat(2400) +
        '\nEND-OF-CONTRACT: greet returns Hello.\n';
      const scenario = parallelTurns();
      scenario.turns[1] = turns.task('ar', { 'docs/contracts/greet.md': large });
      stack = await startStack(scratch, [], scenario);
      const s = stack;
      {
        const roles = (await s.app.request('GET', '/api/roles')).json as Array<{
          id: string;
          current: { spec: Record<string, unknown>; prompt: string };
        }>;
        const reviewer = roles.find((role) => role.id === 'reviewer')!;
        const draft = await s.app.request('POST', '/api/roles/reviewer/versions', {
          spec: {
            ...reviewer.current.spec,
            harness: reviewerHarness,
            model: null,
            effort: 'medium',
            budget: { ...(reviewer.current.spec.budget as object), max_minutes: 17 },
          },
          prompt: reviewer.current.prompt,
        });
        const version = (draft.json as { version: number }).version;
        await s.app.request('POST', `/api/roles/reviewer/versions/${version}/publish`);
      }
      let reviews = 0;
      let architectCalls = 0;
      const reviewBudgets: number[] = [];
      for (const adapter of Object.values(s.app.ctx.harnesses)) {
        const run = adapter.run.bind(adapter);
        adapter.run = async (req, publish, signal) => {
          if (req.role.id === 'architect') architectCalls++;
          if (!req.prompt.includes('Mode: contract alignment')) return run(req, publish, signal);
          reviews++;
          reviewBudgets.push(req.timeoutMs);
          expect(req.role.effort).toBe('medium');
          expect(req.briefingOnly).toBe(false);
          expect(req.role.group).toBe('control');
          expect(req.role.prompt).toContain('This operation reviews consistency');
          expect(req.reportScope).toContain('Implementation, code quality, test coverage');
          expect(req.prompt).not.toContain('Shared task JSON memory:');
          const file = req.prompt.match(/Evidence artifact: ([^\r\n]+)/)?.[1];
          expect(file).toBeTruthy();
          expect(file!.startsWith(req.memoryDir!)).toBe(true);
          expect(join(file!, '..')).toBe(req.cwd);
          expect(readFileSync(join(req.cwd, '.git', 'HEAD'), 'utf8')).toContain('ref:');
          expect(readFileSync(file!, 'utf8')).toContain('END-OF-CONTRACT: greet returns Hello.');
          if (dirty && reviews === 2)
            expect(readFileSync(file!, 'utf8')).toContain('# Additional contract context');
          expect(req.prompt).not.toContain(large);
          const result = await run(req, publish, signal);
          return reviews === 1
            ? { ...result, status: 'timeout', error: 'review interrupted', output: null }
            : result;
        };
      }
      const issue = await s.openIssue();
      await s.reach(issue.externalKey, 'escalated');
      expect(reviews).toBe(1);
      expect(reviewBudgets).toEqual([17 * 60_000]);
      const before = architectCalls;
      const detail = await s.detail(issue.externalKey);
      const architect = detail.tasks.find((task) => task.key === 'ar')!;
      if (dirty) {
        const [task] = await s.app.ctx.db.select().from(taskRows).where(eq(taskRows.id, architect.id));
        writeFileSync(
          join(task!.worktreePath!, 'docs/contracts/notes.md'),
          '# Additional contract context\n',
        );
      }
      await s.app.request('POST', `/api/work-items/${detail.item.id}/commands`, {
        command: 'retry',
        args: [],
      });
      await s.reach(issue.externalKey, 'awaiting_approval');
      expect(reviews).toBe(2);
      if (!dirty) expect(architectCalls).toBe(before);
      const reused = await s.app.ctx.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, architect.id), eq(events.type, 'run.reused')));
      expect(reused).toHaveLength(dirty ? 0 : 1);
      const gates = await s.app.ctx.db
        .select()
        .from(checks)
        .where(and(eq(checks.taskId, architect.id), eq(checks.name, 'contract_alignment')));
      expect(gates.map((gate) => gate.ok)).toEqual([false, true]);
    },
  );

  it('runs frontend and backend at the same time on different harnesses and merges cleanly (GitHub)', async () => {
    stack = await startStack(scratch, [], parallelTurns(), { checks: {} });
    const issue = await stack.openIssue();
    const detail = await expectParallelRun(stack, issue.externalKey);
    const backend = detail.tasks.find((t) => t.key === 'be')!;
    const [evidence] = await stack.app.ctx.db
      .select()
      .from(checks)
      .where(and(eq(checks.taskId, backend.id), eq(checks.name, 'execution_evidence')));
    expect(evidence).toMatchObject({
      ok: false,
      detail: { status: 'not_configured', skipped: true, required: false },
    });
    await waitFor(async () => stack!.app.tracker.prs.size === 1, { what: 'PR' });
  });

  it.each([false, true])(
    'holds developers until the architect fixes a conflicting contract (large %s)',
    async (large) => {
      const tasks = parallelPlan();
      tasks.tasks[0]!.depends_on = ['spec'];
      const spec = { 'docs/specs/greet.md': '# Greet\n\nREQ-1: Return `Hello, <name>!`.\n' };
      const padding = large ? '\nReference context.\n'.repeat(3200) : '';
      const scenario = parallelTurns();
      scenario.turns.splice(
        0,
        3,
        turns.plan({
          ...tasks,
          tasks: [
            ...plan([
              {
                key: 'spec',
                role: 'analyst',
                title: 'Write the spec',
                depends_on: [],
                allowed_paths: ['docs/specs/**'],
              },
            ]).tasks,
            ...tasks.tasks,
          ],
        }),
        turns.task('spec', spec),
        turns.task('ar', { 'docs/contracts/greet.md': padding + '# Greet\n\nREQ-1: Return `Hi <name>`.\n' }),
        contractReview('The required greeting differs.', [
          {
            severity: 'major',
            file: 'docs/contracts/greet.md',
            line: 3,
            title: 'REQ-1 conflicts',
            detail: 'docs/specs/greet.md requires Hello with punctuation.',
            criterion_id: 'REQ-1',
          },
        ]),
        turns.task(
          'ar',
          { 'docs/contracts/greet.md': padding + contract['docs/contracts/greet.md'] },
          {},
          { sleep_ms: 2500 },
        ),
        contractReview('REQ-1 now matches docs/specs/greet.md.'),
      );
      // Docs/decisions/0114: the failed contract review goes to the supervisor, which routes the correction.
      scenario.turns.push(
        turns.decide('rework', {
          reason: 'The contract conflicts with REQ-1 in docs/specs/greet.md.',
          rework_instructions: 'Make REQ-1 in docs/contracts/greet.md return `Hello, <name>!`.',
        }),
      );
      stack = await startStack(scratch, [], scenario);
      const s = stack;
      const issue = await s.openIssue();
      const blocked = await waitFor(
        async () => {
          const d = await s.detail(issue.externalKey);
          const reworkStarted = d.tasks.some((t) => t.key === 'ar' && t.cycle === 2);
          const developersStarted = d.runs.some((r) => ['frontend', 'backend'].includes(r.roleId));
          return reworkStarted || developersStarted ? d : false;
        },
        { timeoutMs: 45_000, what: 'architect receives contract corrections before implementation' },
      );
      expect(blocked.tasks.filter((t) => ['fe', 'be'].includes(t.key)).map((t) => t.state)).toEqual([
        'pending',
        'pending',
      ]);
      expect(blocked.runs.some((r) => ['frontend', 'backend'].includes(r.roleId))).toBe(false);
      expect(
        blocked.decisions.find((d) => d.taskId === blocked.tasks.find((t) => t.key === 'ar')?.id)?.reason,
      ).toContain('REQ-1');
      await s.reach(issue.externalKey, 'awaiting_approval');
      const architect = (await s.detail(issue.externalKey)).tasks.find((t) => t.key === 'ar')!;
      expect(architect).toMatchObject({
        state: 'accepted',
        cycle: 2,
      });
      const ledger = await s.app.ctx.db
        .select()
        .from(checks)
        .where(and(eq(checks.taskId, architect.id), eq(checks.name, 'contract_alignment')));
      expect(ledger.sort((a, b) => a.cycle - b.cycle)).toMatchObject([
        {
          cycle: 1,
          ok: false,
          detail: { required: true, status: 'changes_required', specs: ['docs/specs/greet.md'] },
        },
        {
          cycle: 2,
          ok: true,
          detail: { required: true, status: 'approved', head: expect.stringMatching(/^[0-9a-f]{40}$/) },
        },
      ]);
    },
    180_000,
  );

  it('fails a Codex task that runs a command its role denies, then reworks it (0025)', async () => {
    const scenario = parallelTurns();
    scenario.turns.splice(
      3,
      1,
      turns.task('fe', page, {}, { events: [{ type: 'tool', name: "bash -lc 'git push origin main'" }] }),
      turns.task('fe', page),
    );
    // Docs/decisions/0114: the failed role_rules check goes to the supervisor's decision.
    scenario.turns.push(turns.decide('rework', { rework_instructions: 'Do not push; the factory pushes.' }));
    stack = await startStack(scratch, [], scenario);
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval', 180_000);
    const d = await stack.detail(issue.externalKey);
    const fe = d.tasks.find((t) => t.key === 'fe')!;
    expect(fe).toMatchObject({ state: 'accepted', cycle: 2 });
    const checks = (
      d as unknown as {
        checks: Array<{ taskId: string; cycle: number; name: string; ok: boolean; summary: string }>;
      }
    ).checks
      .filter((c) => c.taskId === fe.id && c.name === 'role_rules')
      .map((c) => [c.cycle, c.ok, c.summary]);
    expect(checks).toEqual([
      [1, false, "The role does not allow this: ran bash -lc 'git push origin main'"],
      [2, true, 'No denied file changed and no denied command run (0 command(s))'],
    ]);
    // Claude Code roles enforce their rules in the CLI and get no role_rules check.
    const be = d.tasks.find((t) => t.key === 'be')!;
    expect(
      (d as unknown as { checks: Array<{ taskId: string; name: string }> }).checks.some(
        (c) => c.taskId === be.id && c.name === 'role_rules',
      ),
    ).toBe(false);
  });

  it('runs the same scenario when the issue comes from Linear', async () => {
    const tracker = new FakeTracker('linear');
    stack = await startStack(scratch, [], parallelTurns(), {}, { tracker }, 'linear');
    const s = stack;
    const issue = await s.openIssue();
    expect(issue.externalKey).toBe('FAKE-1');
    await expectParallelRun(s, issue.externalKey);

    // Child issues with blocks relations, a cycle for the due date, no milestone and no PR (no GitHub bound).
    await waitFor(async () => tracker.issues.get(issue.externalId)!.subIssues.length === 5, {
      what: 'child issues',
    });
    const ops = tracker.ops;
    const blocks = ops.filter((o) => o.op === 'relation.blocks');
    expect(blocks).toHaveLength(8);
    expect(ops.some((o) => o.op === 'cycle.assign')).toBe(true);
    expect(ops.some((o) => o.op === 'milestone.upsert')).toBe(false);
    expect(tracker.prs.size).toBe(0);
    const qa = tracker.issues.get(tracker.issues.get(issue.externalId)!.subIssues[3]!)!;
    expect(qa.body).toContain('Blocked by FAKE-');
    await waitFor(
      async () =>
        tracker.commentsOn(issue.externalId).some((c) => c.body.includes('on branch `factory/fake-1`')),
      { what: 'approval comment naming the branch' },
    );

    // Commands work from Linear comments too.
    tracker.comment(issue.externalId, '/factory approve', 'alice');
    await s.reconcile();
    await s.reach(issue.externalKey, 'done');
  });
});
