// M3 acceptance (section 17), fake mode: the tracker as project management. Sub-issues, milestone, plan and
// phase comments and board status change through a run; comment commands steer it; hand edits of factory-owned
// labels are reverted; a closed sub-issue stops its task; a scheduled job opens and closes its own issue.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schedules, sql } from '@factory/db';
import { waitFor } from '@factory/orchestrator/testing';
import { parseMarker } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-m3-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const BOARD = {
  status_mapping: {
    github: { planning: 'Todo', in_progress: 'In progress', awaiting_approval: 'In review', done: 'Done' },
  },
};
const fullRun = () => ({
  turns: [
    turns.plan(featurePlan()),
    turns.task('be', greetFiles),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

/** Waits until the outbox has nothing left to send. */
const drained = (s: Stack) =>
  waitFor(
    async () => {
      const r = await s.app.ctx.db.execute<{ n: number }>(
        sql`select count(*)::int as n from outbox where status in ('pending', 'failed')`,
      );
      return r.rows[0]!.n === 0;
    },
    { what: 'outbox drained' },
  );

const comments = (s: Stack, issue: string) => s.app.tracker.commentsOn(issue);
const commented = (s: Stack, issue: string, text: string) =>
  waitFor(async () => comments(s, issue).some((c) => c.body.includes(text)), { what: `comment "${text}"` });
const say = async (s: Stack, issue: string, body: string) => {
  s.app.tracker.comment(issue, body, 'alice');
  await s.reconcile();
};

describe('M3 tracker as project management (fake)', () => {
  it('by default keeps the issue quiet: no phase comments, and the plan comment shows progress (0060)', async () => {
    stack = await startStack(scratch, [], fullRun(), BOARD);
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    await drained(s);
    const t = s.app.tracker;
    const all = [...t.comments.values()];
    expect(all.filter((c) => c.body.includes('kind=phase'))).toEqual([]);
    const plan = t.commentsOn(issue.externalId).filter((c) => c.body.includes('kind=plan'));
    expect(plan).toHaveLength(1);
    expect(plan[0]!.body).toContain('- [x] **be**');
    // The same comment was edited while the work ran, with where each task stood.
    const edits = t.ops.filter(
      (o) => o.op === 'comment.upsert' && o.body.includes('kind=plan') && o.body.includes('· _running_'),
    );
    expect(edits.length).toBeGreaterThan(0);
  });

  it('shows sub-issues, a milestone, plan and phase comments and board status through a run', async () => {
    stack = await startStack(scratch, [], fullRun(), { ...BOARD, sync: { phase_comments: true } });
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    await drained(s);

    const t = s.app.tracker;
    const parent = t.issues.get(issue.externalId)!;
    expect(parent.subIssues).toHaveLength(3);
    const subs = parent.subIssues.map((n) => t.issues.get(n)!);
    expect(subs.map((x) => x.title)).toEqual([
      'be: Implement greet()',
      'qa: Test greet() edge cases',
      'rv: Review the change',
    ]);
    expect(subs.every((x) => x.state === 'closed')).toBe(true);
    expect(subs[0]!.labels).toEqual(
      expect.arrayContaining([
        'factory:task',
        'factory:role/backend',
        'factory:harness/claude_code',
        'factory:cycle/1',
      ]),
    );
    expect(subs[2]!.labels).toContain('factory:harness/claude_code');
    expect(subs[1]!.body).toContain(`Blocked by #${subs[0]!.externalId}`);
    expect(subs[0]!.body).toContain(`Part of #${issue.externalId}`);

    // Milestone named after the item, with a due date, holding the parent and every sub-issue.
    const milestone = t.milestones.get(parent.milestone!)!;
    expect(milestone.title).toBe(`${issue.externalKey} · Add a greet function`);
    expect(milestone.dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(milestone.issues).toEqual([issue.externalId, ...parent.subIssues]);

    // One plan comment on the parent, edited in place until every task is ticked.
    const planComments = comments(s, issue.externalId).filter((c) => parseMarker(c.body)?.kind === 'plan');
    expect(planComments).toHaveLength(1);
    expect(planComments[0]!.body).toContain('- [x] **be** Implement greet()');
    expect(planComments[0]!.body).toContain(`(#${subs[0]!.externalId})`);
    expect(planComments[0]!.body).not.toContain('- [ ]');

    // Phase comments live on each sub-issue: do, check and act for cycle 1.
    const phases = comments(s, subs[0]!.externalId)
      .map((c) => parseMarker(c.body))
      .filter((m) => m?.kind === 'phase')
      .map((m) => `${m!.attrs.task}:${m!.attrs.cycle}:${m!.attrs.phase}`);
    expect(phases.sort()).toEqual(['be:1:act', 'be:1:check', 'be:1:do']);
    const act = comments(s, subs[0]!.externalId).find((c) => c.body.includes('phase=act'))!;
    expect(act.body).toContain('**accept** (R5)');

    // Board status followed the work item.
    const statuses = t.ops
      .filter((o) => o.op === 'issue.status.set')
      .map((o) => (o as { status: string }).status);
    expect(statuses).toEqual(expect.arrayContaining(['Todo', 'In progress', 'In review']));

    // A person's edit of a factory: label is reverted with a comment.
    t.setLabels(issue.externalId, ['factory', 'factory:kind/bug', 'needs-design']);
    await s.reconcile();
    await commented(s, issue.externalId, 'put its labels back');
    await drained(s);
    expect(t.issues.get(issue.externalId)!.labels.sort()).toEqual([
      'factory',
      'factory:kind/feature',
      'needs-design',
    ]);

    // /factory approve finishes it. The pull request stays open for a person to merge, and the done comment says so
    // instead of reading as if the work had landed (docs/decisions/0124).
    await say(s, issue.externalId, '/factory approve');
    await s.reach(issue.externalKey, 'done');
    await commented(s, issue.externalId, 'ran `/factory approve` for @alice');
    await commented(s, issue.externalId, 'approved but still open: a person merges it');
    await drained(s);
    expect([...t.prs.values()].map((p) => p.merged ?? false)).toEqual([false]);
  });

  it('merges the pull request on /factory approve when the project sets merge_on_approve (0124)', async () => {
    stack = await startStack(scratch, [], fullRun(), { ...BOARD, policies: { merge_on_approve: true } });
    const s = stack;
    const t = s.app.tracker;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    await drained(s);
    expect([...t.prs.values()].map((p) => p.merged ?? false)).toEqual([false]);
    await say(s, issue.externalId, '/factory approve');
    await s.reach(issue.externalKey, 'done');
    await commented(s, issue.externalId, 'the factory is merging the pull request');
    await waitFor(async () => [...t.prs.values()].every((p) => p.merged), {
      what: 'the merged pull request',
    });
    expect(t.ops.filter((o) => o.op === 'pr.merge')).toHaveLength(1);
  });

  it('pauses, resumes, replans and stops from comments', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.replan(featurePlan('2')),
          turns.task('be', greetFiles, {}, { sleep_ms: 2500 }),
          turns.task('be2', greetFiles, {}, { sleep_ms: 2500 }),
        ],
      },
      BOARD,
    );
    const s = stack;
    const issue = await s.openIssue();
    await waitFor(async () => (await s.detail(issue.externalKey)).tasks.some((t) => t.state === 'running'), {
      what: 'a running task',
    });

    await say(s, issue.externalId, '/factory pause');
    await s.reach(issue.externalKey, 'paused');
    await commented(s, issue.externalId, 'ran `/factory pause`');
    await say(s, issue.externalId, '/factory resume');
    await s.reach(issue.externalKey, 'in_progress');

    await say(s, issue.externalId, '/factory replan split nothing, just start over');
    await waitFor(async () => (await s.detail(issue.externalKey)).plan?.version === 2, { what: 'plan v2' });
    await s.reach(issue.externalKey, 'in_progress');
    const d = await s.detail(issue.externalKey);
    expect(d.tasks.map((t) => t.key)).toEqual(['be2', 'qa2', 'rv2']);

    await say(s, issue.externalId, '/factory stop');
    await s.reach(issue.externalKey, 'cancelled');
    await drained(s);
    const subs = s.app.tracker.issues
      .get(issue.externalId)!
      .subIssues.map((n) => s.app.tracker.issues.get(n)!);
    expect(subs).toHaveLength(6);
    expect(subs.every((x) => x.state === 'closed')).toBe(true);
    // The replan moved the same milestone instead of opening a second one.
    expect(s.app.tracker.milestones.size).toBe(1);
  });

  it('stops a task whose sub-issue a person closes, and escalates the item', async () => {
    stack = await startStack(scratch, [], {
      turns: [turns.plan(featurePlan()), turns.task('be', greetFiles, {}, { sleep_ms: 4000 })],
    });
    const s = stack;
    const issue = await s.openIssue();
    await waitFor(async () => s.app.tracker.issues.get(issue.externalId)!.subIssues.length === 3, {
      what: 'sub-issues',
    });
    const be = s.app.tracker.issues.get(issue.externalId)!.subIssues[0]!;
    s.app.tracker.close(be);
    await s.reconcile();
    await s.reach(issue.externalKey, 'escalated');
    const d = await s.detail(issue.externalKey);
    expect(d.tasks.find((t) => t.key === 'be')!.state).toBe('cancelled');
    await commented(s, issue.externalId, 'closed by hand');
  });

  it('opens an issue for a scheduled job, runs it with its playbook and closes the issue when it settles', async () => {
    stack = await startStack(
      scratch,
      [],
      fullRun(),
      { schedules: [{ name: 'Nightly dependency check', cron: '0 2 * * *', playbook: 'deps-update' }] },
      { loops: { outboxMs: 100, outboxIntervalMs: 100, tickMs: 500, reconcileMs: 60_000, schedulesMs: 300 } },
    );
    const s = stack;
    await s.app.ctx.db.update(schedules).set({ nextRunAt: new Date(Date.now() - 1000) });

    const opened = await waitFor(
      async () => [...s.app.tracker.issues.values()].find((i) => i.labels.includes('factory:scheduled')),
      { what: 'scheduled issue' },
    );
    expect(opened.author).toBe('factory-bot');
    expect(opened.title).toMatch(/^Nightly dependency check · \d{4}-\d{2}-\d{2}$/);
    await s.reach(opened.externalKey, 'awaiting_approval');
    const d = await s.detail(opened.externalKey);
    expect(d.item.kind).toBe('scheduled');
    expect(d.judgments.some((j) => j.checkpoint === 'intake.triage')).toBe(false);

    const approve = await s.app.request('POST', `/api/work-items/${d.item.id}/commands`, {
      command: 'approve',
    });
    expect(approve.status).toBe(200);
    await s.reach(opened.externalKey, 'done');
    await waitFor(async () => s.app.tracker.issues.get(opened.externalId)!.state === 'closed', {
      what: 'scheduled issue closed',
    });
  });
});
