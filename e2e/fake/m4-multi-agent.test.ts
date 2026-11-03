// M4 acceptance (section 17), fake mode: a feature with frontend and backend tasks runs them at the same time on
// different harnesses and merges cleanly; the same scenario passes when the issue comes from Linear.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  it('runs frontend and backend at the same time on different harnesses and merges cleanly (GitHub)', async () => {
    stack = await startStack(scratch, [], parallelTurns());
    const issue = await stack.openIssue();
    await expectParallelRun(stack, issue.externalKey);
    await waitFor(async () => stack!.app.tracker.prs.size === 1, { what: 'PR' });
  });

  it('fails a Codex task that runs a command its role denies, then reworks it (0025)', async () => {
    const scenario = parallelTurns();
    scenario.turns.splice(
      2,
      1,
      turns.task('fe', page, {}, { events: [{ type: 'tool', name: "bash -lc 'git push origin main'" }] }),
      turns.task('fe', page),
    );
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
