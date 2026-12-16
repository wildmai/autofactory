// Docs/decisions/0029, fake mode: the work item's Check phase. The checker runs the merged work against the issue,
// failed checks are placed on a task merge by bisect, and rules C1–C4 decide; F2 replans for a read-only task.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choice } from '@factory/fake-jev';
import { integrationBranch } from '@factory/workspace';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, remoteFile, report } from './helpers';
import { KINDS, type Stack, edgeTest, featurePlan, plan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-checker-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const checkerOn = { policies: { checker: true } };
const checked = (over: Record<string, unknown> = {}) =>
  report({
    summary: 'Ran greet() end to end',
    files_changed: [],
    commands_run: [
      { cmd: "node -e \"import('./src/greet.js').then(m => console.log(m.greet(' Ava ')))\"", exit_code: 0 },
    ],
    acceptance: [{ id: 'ISSUE', met: true, evidence: 'greet works from a script' }],
    ...over,
  });
const checkTurn = (over: Record<string, unknown> = {}, when: Record<string, unknown> = {}) => ({
  when: { prompt_includes: '# Check ', ...when },
  report: checked(over),
});

type Full = {
  item: { id: string; state: string };
  tasks: Array<{ id: string; key: string; state: string; cycle: number }>;
  runs: Array<{
    taskId: string | null;
    kind: string;
    cycle: number;
    sessionId: string | null;
    status: string;
  }>;
  decisions: Array<{ taskId: string | null; ruleId: string | null; action: string; reason: string }>;
  findings: Array<{ taskId: string | null; ownerTaskId: string | null; status: string; file: string }>;
  plan: { version: number } | null;
};
async function full(s: Stack, key: string): Promise<Full> {
  const d = await s.detail(key);
  return (await s.app.request('GET', `/api/work-items/${d.item.id}`)).json as Full;
}
/** Waits for the state, printing the item's recent events when it does not come. */
async function reach(s: Stack, key: string, state: string) {
  try {
    await s.reach(key, state, 100_000);
  } catch (e) {
    const d = await s.detail(key);
    const events = (await s.app.request('GET', `/api/events?work_item=${d.item.id}&limit=60`)).json as Array<{
      type: string;
      data: unknown;
    }>;
    console.error(
      events
        .filter((x) => x.type !== 'run.log')
        .map((x) => `${x.type} ${JSON.stringify(x.data)}`)
        .join('\n'),
    );
    throw e;
  }
}
const itemRules = (d: Full) => d.decisions.filter((x) => x.taskId === null).map((x) => x.ruleId);

describe('the work item Check phase (0029)', () => {
  it('preserves evidence and diagnoses a repeated checker crash even at zero price (0108)', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
          { when: { prompt_includes: '# Check ' }, times: 2, is_error: true, exit_code: 1, cost_usd: 0 },
        ],
      },
      { ...checkerOn, budgets: { daily_usd: 0, per_work_item_usd: 0 } },
    );
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'escalated');
    const d = await full(s, issue.externalKey);
    expect(itemRules(d)).toEqual(['C0', 'C4']);
    expect(d.decisions.at(-1)?.reason).toContain('repeated the same failure after recovery');
    expect(d.tasks.every((task) => task.state === 'accepted')).toBe(true);
    expect(d.runs.filter((run) => run.kind === 'checker').map((run) => run.status)).toEqual([
      'failed',
      'failed',
    ]);
  });

  it('a checker finding reopens the backend task; the checker passes on recheck, in its own session', async () => {
    const trimmed = { 'src/greet.js': 'export const greet = (name) => `Hello, ${name.trim()}!`;\n' };
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
          checkTurn({
            status: 'done',
            acceptance: [{ id: 'ISSUE', met: false, evidence: "greet(' Ava ') keeps the spaces" }],
            findings: [
              {
                severity: 'major',
                file: 'src/greet.js',
                line: 1,
                title: 'greet() keeps surrounding spaces',
                detail: "greet(' Ava ') returns 'Hello,  Ava !'.",
                criterion_id: 'ISSUE',
              },
            ],
          }),
          {
            when: { prompt_includes: '## Findings from checker (checker)' },
            files: trimmed,
            report: report({ summary: 'Trimmed the name', files_changed: ['src/greet.js'] }),
          },
          checkTurn({}, { prompt_includes: '## Recheck', resume: true }),
        ],
      },
      checkerOn,
    );
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    const be = d.tasks.find((t) => t.key === 'be')!;
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 2],
      ['qa', 'accepted', 1],
      ['rv', 'accepted', 1],
    ]);
    expect(itemRules(d)).toEqual(['C2', 'C1']);
    expect(d.findings).toMatchObject([
      { taskId: null, ownerTaskId: be.id, status: 'fixed', file: 'src/greet.js' },
    ]);
    // The backend agent resumed the session that wrote greet(); the checker resumed its own.
    const beRuns = d.runs.filter((r) => r.taskId === be.id).sort((a, b) => a.cycle - b.cycle);
    expect(beRuns[1]!.sessionId).toBe(beRuns[0]!.sessionId);
    const checks = d.runs.filter((r) => r.kind === 'checker').sort((a, b) => a.cycle - b.cycle);
    expect(checks.map((r) => [r.taskId, r.cycle, r.status])).toEqual([
      [null, 1, 'succeeded'],
      [null, 2, 'succeeded'],
    ]);
    expect(checks[1]!.sessionId).toBe(checks[0]!.sessionId);
    expect(remoteFile(s.remote, integrationBranch(issue.externalKey), 'src/greet.js')).toContain('trim()');
    // Docs/decisions/0123: Jev judges the checker's criteria with the full checks that passed on the merged commit
    // and the merged change, not from the checker's word alone.
    const checkerJudgments = s.jev.requests.filter(
      (r) =>
        r.checkpoint === 'check.acceptance' &&
        String((r.state as { task?: { key?: string } }).task?.key).endsWith('/check') &&
        'criterion' in (r.state as object),
    );
    expect(checkerJudgments.length).toBeGreaterThan(0);
    for (const r of checkerJudgments) {
      const state = r.state as {
        checks: Array<{ name: string; ok: boolean }>;
        untrusted: { fenced: string };
      };
      expect(state.checks.map((c) => c.name)).toContain('test');
      expect(state.checks.every((c) => c.ok)).toBe(true);
      expect(state.untrusted.fenced).toContain('The change (patch):');
      expect(state.untrusted.fenced).toContain('src/greet.js');
    }
  });

  it('merged tests that fail are placed on the merge that broke them, and that task fixes it', async () => {
    // A bug plan (reproduce first), so two developers can run side by side on paths that do not overlap.
    const twoTasks = plan([
      {
        key: 'qa',
        role: 'tester',
        title: 'Test the README',
        depends_on: [],
        allowed_paths: ['tests/readme.test.js'],
      },
      {
        key: 'a',
        role: 'backend',
        title: 'Add a total test',
        depends_on: ['qa'],
        allowed_paths: ['tests/total.test.js'],
      },
      {
        key: 'b',
        role: 'backend',
        title: 'Rename add to sum',
        depends_on: ['qa'],
        allowed_paths: ['src/**', 'tests/math.test.js'],
      },
      {
        key: 'rv',
        role: 'reviewer',
        title: 'Review the change',
        depends_on: ['qa', 'a', 'b'],
        allowed_paths: [],
      },
    ]);
    const readmeTest = {
      'tests/readme.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { readFileSync } from 'node:fs';\ntest('readme', () => assert.ok(readFileSync('README.md', 'utf8')));\n",
    };
    const totalTest = {
      'tests/total.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../src/math.js';\ntest('totals', () => assert.equal(add(2, 2), 4));\n",
    };
    const renamed = {
      'src/math.js': 'export const sum = (a, b) => a + b;\n',
      'tests/math.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from '../src/math.js';\ntest('sums', () => assert.equal(sum(1, 2), 3));\n",
    };
    stack = await startStack(
      scratch,
      [
        {
          checkpoint: 'intake.triage',
          answers: {
            kind: choice(KINDS, 'bug', 0.95),
            high_risk: { noul: 0.05 },
            size: choice(['XS', 'S', 'M', 'L', 'XL'], 'M', 0.9),
          },
        },
      ],
      {
        turns: [
          turns.plan(twoTasks),
          turns.task('a', totalTest),
          // Each passes alone; b finishes seconds later, so it is merged second and breaks a's test.
          turns.task('b', renamed, {}, { sleep_ms: 3000 }),
          turns.task('qa', readmeTest),
          turns.review('rv'),
          {
            when: { prompt_includes: '# Task b:' },
            files: { 'src/math.js': 'export const sum = (a, b) => a + b;\nexport const add = sum;\n' },
            report: report({ summary: 'Kept add as an alias of sum', files_changed: ['src/math.js'] }),
          },
          checkTurn(),
        ],
      },
      checkerOn,
    );
    const s = stack;
    const issue = await s.openIssue('Rename add to sum');
    await reach(s, issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    const bisected = (
      await s.app.request('GET', `/api/events?work_item=${d.item.id}&type=integration.bisected`)
    ).json as Array<{ data: { check: string; result: string; task: string } }>;
    expect(bisected).toHaveLength(1);
    expect(bisected[0]!.data).toMatchObject({ check: 'test', result: 'placed' });
    // b, merged second, broke the merged tests; only it was reopened.
    expect(bisected[0]!.data.task).toBe('b');
    expect(d.tasks.map((t) => [t.key, t.cycle])).toEqual([
      ['qa', 1],
      ['a', 1],
      ['b', 2],
      ['rv', 1],
    ]);
    expect(itemRules(d)).toEqual(['C2', 'C1']);
    expect(d.findings).toMatchObject([{ taskId: null, file: 'check:test', status: 'fixed' }]);
    expect(remoteFile(s.remote, integrationBranch(issue.externalKey), 'src/math.js')).toContain('add = sum');
  });

  it('a criterion the checker finds unmet and nobody owns replans (C3); the new task closes it', async () => {
    const v2 = plan([
      ...featurePlan().tasks.slice(0, 2),
      {
        key: 'doc',
        role: 'analyst',
        title: 'Document greet()',
        depends_on: ['be'],
        allowed_paths: ['README.md'],
      },
      {
        key: 'rv2',
        role: 'reviewer',
        title: 'Review the change',
        depends_on: ['be', 'qa', 'doc'],
        allowed_paths: [],
      },
    ]);
    stack = await startStack(
      scratch,
      [
        {
          checkpoint: 'check.acceptance',
          state_includes: '"id":"ISSUE"',
          times: 1,
          answers: { met: { noul: 0.2 } },
        },
      ],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.replan(v2),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
          turns.task('doc', { 'README.md': '# sample\n\n`greet(name)` returns "Hello, <name>!".\n' }),
          turns.review('rv2'),
          // Docs/decisions/0046: the checker says what is missing; a low answer alone would not replan.
          {
            ...checkTurn({
              acceptance: [
                { id: 'ISSUE', met: false, evidence: 'The README does not say how to use greet()' },
              ],
            }),
            times: 1,
          },
          checkTurn(),
        ],
      },
      checkerOn,
    );
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    expect(d.plan?.version).toBe(2);
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 1],
      ['qa', 'accepted', 1],
      ['doc', 'accepted', 1],
      ['rv2', 'accepted', 1],
    ]);
    expect(itemRules(d)).toEqual(['C3', 'C1']);
    expect(d.decisions.find((x) => x.ruleId === 'C3')!.reason).toContain('criteria not met: ISSUE (0.20)');
  });

  it('a check that already fails on the default branch escalates and says so', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
          checkTurn(),
        ],
      },
      {
        ...checkerOn,
        // A check the task worktrees skip (as a CI-only check would), and that fails everywhere else.
        checks: {
          test: 'node --test tests/*.test.js',
          custom: [
            // Docs/decisions/0074: its result depends on where it runs, so its passes are not cached by tree.
            {
              id: 'ci',
              command: `node -e "process.exit(process.cwd().split(require('node:path').sep).includes('worktrees')?0:1)"`,
              required: true,
              cache: false,
            },
          ],
        },
        policies: { checker: true },
      },
    );
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'escalated');
    const d = await full(s, issue.externalKey);
    expect(itemRules(d)).toEqual(['C4']);
    expect(d.decisions.at(-1)!.reason).toContain('custom:ci already fails on the default branch');
    expect(d.runs.filter((r) => r.kind === 'checker')).toHaveLength(0);
  });

  it('a checker out of usage waits for the reset, twice, without spending its retry or escalating (0055)', async () => {
    const resetsAt = () => Math.floor(Date.now() / 1000) + 3;
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
          { when: { prompt_includes: '# Check ' }, usage_limit: { resets_at: resetsAt() } },
          { when: { prompt_includes: '# Check ' }, usage_limit: { resets_at: resetsAt() + 2 } },
          checkTurn(),
        ],
      },
      { ...checkerOn, policies: { checker: true } },
    );
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    expect(itemRules(d)).toEqual(['C0L', 'C0L', 'C1']);
    expect(
      d.runs
        .filter((r) => r.kind === 'checker')
        .map((r) => r.status)
        .sort(),
    ).toEqual(['failed', 'failed', 'succeeded']);
  });

  it('a reviewer finding in a file no task owns replans (F2) instead of reworking the reviewer', async () => {
    const v2 = plan([
      ...featurePlan().tasks.slice(0, 2),
      {
        key: 'doc',
        role: 'analyst',
        title: 'Document greet()',
        depends_on: ['be'],
        allowed_paths: ['README.md'],
      },
      {
        key: 'rv2',
        role: 'reviewer',
        title: 'Review the change',
        depends_on: ['be', 'qa', 'doc'],
        allowed_paths: [],
      },
    ]);
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        turns.replan(v2),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        {
          when: { prompt_includes: '# Task rv:' },
          report: {
            verdict: 'request_changes',
            summary: 'The README does not mention greet().',
            findings: [
              {
                severity: 'major',
                file: 'README.md',
                line: null,
                title: 'greet() is not documented',
                detail: 'The issue asks for a documented function.',
                criterion_id: null,
              },
            ],
          },
        },
        turns.task('doc', { 'README.md': '# sample\n\n`greet(name)` returns "Hello, <name>!".\n' }),
        turns.review('rv2'),
      ],
    });
    const s = stack;
    const issue = await s.openIssue();
    await reach(s, issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    expect(d.plan?.version).toBe(2);
    expect(d.decisions.map((x) => `${x.action}:${x.ruleId}`)).toContain('replan:F2');
    expect(d.decisions.find((x) => x.ruleId === 'F2')!.reason).toContain(
      'greet() is not documented (README.md)',
    );
    expect(d.findings).toMatchObject([{ file: 'README.md', ownerTaskId: null, status: 'unrouted' }]);
  });
});
