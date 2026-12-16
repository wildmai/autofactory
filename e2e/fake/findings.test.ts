// Docs/decisions/0028, fake mode: a problem one task finds in another task's work reopens the task that owns it.
// The owner resumes its own session with the findings, the reporter checks again, and a limit ends a loop.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { integrationBranch } from '@factory/workspace';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, remoteFile, report } from './helpers';
import { ASSESSMENT, type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-findings-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const trimmed = { 'src/greet.js': 'export const greet = (name) => `Hello, ${name.trim()}!`;\n' };
const untrimmed = {
  severity: 'major',
  file: 'src/greet.js',
  line: 1,
  title: 'greet() keeps surrounding spaces',
  detail: "greet(' Ava ') returns 'Hello,  Ava !'; trim the name.",
  criterion_id: null,
};
const requestChanges = {
  verdict: 'request_changes',
  summary: 'One problem in greet().',
  findings: [untrimmed],
};
const approve = { verdict: 'approve', summary: 'Fixed.', findings: [] };

type Full = {
  item: { id: string };
  tasks: Array<{ id: string; key: string; state: string; cycle: number }>;
  runs: Array<{ taskId: string; cycle: number; sessionId: string | null; status: string }>;
  decisions: Array<{ taskId: string; ruleId: string | null; action: string; reason: string }>;
  findings: Array<{ taskId: string; ownerTaskId: string | null; status: string; title: string }>;
};
async function full(s: Stack, key: string): Promise<Full> {
  const d = await s.detail(key);
  return (await s.app.request('GET', `/api/work-items/${d.item.id}`)).json as Full;
}

describe('findings reopen the task that owns the work (0028)', () => {
  it('a review sends its finding back to the backend agent, which fixes it using recorded evidence', async () => {
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        { when: { prompt_includes: '# Task rv:' }, report: requestChanges },
        // Matches only when the reopened run's prompt carries the review's finding.
        {
          when: { prompt_includes: '## Findings from rv (reviewer)' },
          files: trimmed,
          report: report({ summary: 'Trimmed the name', files_changed: ['src/greet.js'] }),
        },
        // Matches only when the reviewer's second run is a recheck.
        { when: { prompt_includes: '## Recheck' }, report: approve },
      ],
    });
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    const task = (key: string) => d.tasks.find((t) => t.key === key)!;
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 2],
      ['qa', 'accepted', 1],
      ['rv', 'accepted', 2],
    ]);
    expect(d.decisions.filter((x) => x.ruleId === 'F1').map((x) => [x.taskId, x.action])).toEqual([
      [task('rv').id, 'recheck'],
    ]);
    // TODO invocations receive the findings in a fresh context and retain their evidence in the ledger.
    const beRuns = d.runs.filter((r) => r.taskId === task('be').id).sort((a, b) => a.cycle - b.cycle);
    expect(beRuns.map((r) => r.cycle)).toEqual([1, 2]);
    expect(beRuns.map((run) => run.sessionId)).toEqual([null, null]);
    expect(d.findings).toMatchObject([
      { taskId: task('rv').id, ownerTaskId: task('be').id, status: 'fixed', title: untrimmed.title },
    ]);
    expect(remoteFile(s.remote, integrationBranch(issue.externalKey), 'src/greet.js')).toContain('trim()');
  });

  it("a tester's failing test reaches the backend agent with the test output, and the tester runs it again", async () => {
    const noEmpty = {
      'src/greet.js': "export const greet = (name) => (name ? `Hello, ${name}!` : 'Hello!');\n",
    };
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', { ...greetFiles, ...noEmpty }),
        {
          when: { prompt_includes: '# Task qa:' },
          files: edgeTest,
          report: report({
            summary: 'Added the empty-name test; it fails because of greet()',
            files_changed: Object.keys(edgeTest),
            findings: [
              {
                severity: 'major',
                file: 'src/greet.js',
                line: 1,
                title: "greet('') returns 'Hello!'",
                detail: "Expected 'Hello, !' as the contract says.",
                criterion_id: null,
              },
            ],
          }),
        },
        // The reopened backend run sees the tester's failed check.
        {
          when: { prompt_includes: "### qa's failed check: test" },
          files: greetFiles,
          report: report({ summary: 'Empty names greet as "Hello, !"', files_changed: ['src/greet.js'] }),
        },
        {
          when: { prompt_includes: '## Recheck' },
          files: edgeTest,
          report: report({ summary: 'The empty-name test passes now', files_changed: [] }),
        },
        turns.review('rv'),
      ],
    });
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state, t.cycle])).toEqual([
      ['be', 'accepted', 2],
      ['qa', 'accepted', 2],
      ['rv', 'accepted', 1],
    ]);
    // The tester was never told to fix greet() itself: no rework of qa, one F1.
    expect(d.decisions.map((x) => x.ruleId)).toEqual(['R5', 'F1', 'R5', 'R5', 'R5']);
    const branch = integrationBranch(issue.externalKey);
    expect(remoteFile(s.remote, branch, 'src/greet.js')).toBe(greetFiles['src/greet.js']);
    expect(remoteFile(s.remote, branch, 'tests/greet-edge.test.js')).toContain('empty name');
  });

  it('diagnoses repeated unchanged findings without relying on cost (0108)', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          {
            when: { prompt_includes: 'Mode: recover' },
            report: {
              action: 'escalate',
              reason: 'The same finding persists after the owner rechecked.',
              rework_instructions: null,
              question_for_human: 'Which evidence resolves this finding?',
              investigate: null,
              assessment: ASSESSMENT,
            },
          },
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          { when: { prompt_includes: '# Task rv:' }, report: requestChanges },
          {
            when: { prompt_includes: '## Findings from rv (reviewer)' },
            report: report({ summary: 'Could not reproduce', files_changed: [] }),
          },
        ],
      },
      // Every simulated planning, implementation and independent review invocation costs one cent.
      { budgets: { per_work_item_usd: 0.42 } },
    );
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'escalated');
    const d = await full(s, issue.externalKey);
    // The repeated finding is compared with the previous reopen's evidence.
    expect(d.decisions.some((x) => x.ruleId === 'F1')).toBe(true);
    // The supervisor requests the concrete decision after the unchanged finding persists.
    expect(d.decisions.at(-1)).toMatchObject({ ruleId: 'R14', action: 'escalate' });
  });
});
