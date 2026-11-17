// Docs/decisions/0083, fake mode: a worker that is blocked on something time will settle sets a timer. The task waits
// (the issue says until when and why), the timer fires or a person wakes it, and the next run resumes the session
// with a note that the wait is over. Stopping the item cancels the timer; a task waits at most three times.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timers, eq, runs } from '@factory/db';
import { waitFor } from '@factory/orchestrator/testing';
import { fireDueTimers } from '@factory/orchestrator/timers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles } from './helpers';
import { type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-timers-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const waits = (times = 1) =>
  turns.task(
    'be',
    {},
    {
      status: 'blocked',
      summary: 'greet() needs left-pad 2.0, which is due today',
      files_changed: [],
      acceptance: [],
      wait: {
        minutes: 90,
        reason: 'left-pad 2.0 is due on npm this afternoon; check `npm view left-pad version`',
      },
    },
    { times },
  );
// Only a run that was told its wait is over finishes the task.
const woken = { ...turns.task('be', greetFiles), when: { prompt_includes: '## The wait is over' } };
const scenario = (times = 1) => ({
  turns: [turns.plan(featurePlan()), woken, waits(times), turns.task('qa', edgeTest), turns.review('rv')],
});

const taskState = async (s: Stack, issue: string, key: string) =>
  (await s.detail(issue)).tasks.find((t) => t.key === key)?.state;
const waiting = (s: Stack, issue: string) =>
  waitFor(async () => (await taskState(s, issue, 'be')) === 'waiting', {
    what: 'be waiting',
    timeoutMs: 60_000,
  });

describe('agents set timers (0083)', () => {
  it('waits with a comment, and the resumed session finishes when the timer fires', async () => {
    const s = await startStack(scratch, [], scenario());
    stack = s;
    const issue = await s.openIssue();
    await waiting(s, issue.externalKey);

    const [timer] = await s.app.ctx.db.select().from(timers);
    expect(timer).toMatchObject({ status: 'pending', minutes: 90 });
    expect(+timer!.fireAt - +timer!.createdAt).toBeGreaterThan(89 * 60_000);
    const comment = await waitFor(
      async () => s.app.tracker.commentsOn(issue.externalId).find((c) => c.body.includes('/factory wake be')),
      { what: 'the wait comment' },
    );
    expect(comment.body).toContain('left-pad 2.0 is due on npm');
    const items = (await s.app.request('GET', `/api/projects/${s.projectId}/work-items`)).json as Array<{
      board: { flag: string | null } | null;
    }>;
    expect(items[0]!.board!.flag).toMatch(/^Waits until \d\d:\d\d UTC · left-pad 2.0 is due on npm/);
    // Nothing fires early.
    expect(await fireDueTimers(s.app.ctx)).toBe(0);

    await fireDueTimers(s.app.ctx, new Date(+timer!.fireAt + 1000));
    await s.reach(issue.externalKey, 'awaiting_approval');
    const be = (await s.app.ctx.db.select().from(runs).where(eq(runs.taskId, timer!.taskId))).sort(
      (a, b) => +a.startedAt! - +b.startedAt!,
    );
    expect(be.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
    // The second run resumed the first one's session.
    expect(be[1]!.argv[be[1]!.argv.indexOf('--resume') + 1]).toBe(be[0]!.sessionId);
    const [fired] = await s.app.ctx.db.select().from(timers);
    expect(fired).toMatchObject({ status: 'fired', firedBy: null });
    expect(fired!.resumedAt).not.toBeNull();
  });

  it('a person wakes it early from the issue; stopping the item cancels a timer', async () => {
    const s = await startStack(scratch, [], scenario());
    stack = s;
    const issue = await s.openIssue();
    await waiting(s, issue.externalKey);
    s.app.tracker.comment(issue.externalId, '/factory wake be', 'alice');
    await s.reconcile();
    await s.reach(issue.externalKey, 'awaiting_approval');
    expect((await s.app.ctx.db.select().from(timers))[0]).toMatchObject({
      status: 'fired',
      firedBy: 'alice',
    });

    // A second item waits, and is stopped while it waits.
    const other = await s.openIssue('Add a farewell');
    await waitFor(async () => (await s.app.ctx.db.select().from(timers)).length === 2, {
      what: 'second timer',
    });
    await waiting(s, other.externalKey);
    const item = (await s.detail(other.externalKey)).item;
    await s.app.request('POST', `/api/work-items/${item.id}/commands`, { command: 'stop' });
    await waitFor(
      async () => (await s.app.ctx.db.select().from(timers)).some((t) => t.status === 'cancelled'),
      { what: 'the cancelled timer' },
    );
    expect(await taskState(s, other.externalKey, 'be')).not.toBe('waiting');
  });

  it('a task waits at most three times; then its blocked report is decided as any other', async () => {
    const s = await startStack(scratch, [], {
      turns: [turns.plan(featurePlan()), waits(10), turns.task('qa', edgeTest), turns.review('rv')],
    });
    stack = s;
    const issue = await s.openIssue();
    for (let n = 1; n <= 3; n++) {
      await waitFor(
        async () =>
          (await s.app.ctx.db.select().from(timers)).filter((t) => t.status === 'pending').length === 1 &&
          (await taskState(s, issue.externalKey, 'be')) === 'waiting',
        { what: `wait ${n}`, timeoutMs: 60_000 },
      );
      await fireDueTimers(s.app.ctx, new Date(Date.now() + 2 * 86_400_000));
    }
    await waitFor(
      async () =>
        !['waiting', 'ready', 'running'].includes((await taskState(s, issue.externalKey, 'be')) ?? ''),
      { what: 'be decided', timeoutMs: 60_000 },
    );
    expect(await s.app.ctx.db.select().from(timers)).toHaveLength(3);
  });
});
