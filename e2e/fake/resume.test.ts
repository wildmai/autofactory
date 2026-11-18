// Docs/decisions/0033: each poll resumes this factory's stalled work items, and an issue belongs to the factory
// with the earliest claim on it, so several factories can watch one repository.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, newId, runs, sql } from '@factory/db';
import { recover } from '@factory/orchestrator/app';
import {
  type Supervisor,
  type TestApp,
  createTestApp,
  skeleton,
  skeletonSupervisor,
  waitFor,
} from '@factory/orchestrator/testing';
import { parseMarker, renderClaim, renderPickedUp } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, report, sampleRepo, setupProject, useScenario, workItemState } from './helpers';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-'));
const SYNC = {
  sync: {
    subissues_for_tasks: false,
    plan_comment: false,
    phase_comments: false,
    schedules_to_milestones: false,
  },
};
const OTHER = { id: '0ther0ther00', name: 'win-box' };

let app: TestApp | null = null;
afterEach(async () => {
  await app?.stop();
  app = null;
});

/** A supervisor whose first `fails` plan calls throw, as a lost network or a crashed CLI would. */
function flakySupervisor(fails: number): { supervisor: () => Supervisor; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    supervisor: () => ({
      ...skeletonSupervisor,
      async plan(...a: Parameters<Supervisor['plan']>) {
        calls += 1;
        if (calls <= fails) throw new Error('network down');
        return skeletonSupervisor.plan(...a);
      },
    }),
  };
}

async function start(supervisor?: () => Supervisor) {
  useScenario(scratch, {
    turns: [{ events: [{ type: 'text', text: 'Adding greet()' }], files: greetFiles, report: report() }],
  });
  app = await createTestApp({ ...skeleton, ...(supervisor ? { supervisor } : {}) });
  await app.start('all');
  const { projectId, bindingId } = await setupProject(app, sampleRepo(), SYNC);
  const reconcile = async () => {
    const before = await count('reconcile.cursor');
    await app!.request('POST', `/api/bindings/${bindingId}/reconcile`);
    await waitFor(async () => (await count('reconcile.cursor')) > before, { what: 'a poll' });
    // The resume pass runs after the cursor is saved: wait for the poll job to finish.
    await waitFor(
      async () =>
        (
          await app!.ctx.db.execute<{ n: number }>(sql`
            select count(*)::int as n from pgboss.job where name = 'reconcile' and state in ('created', 'retry', 'active')`)
        ).rows[0]!.n === 0,
      { what: 'the poll to finish' },
    );
  };
  return { projectId, reconcile };
}

const count = async (type: string, workItemId?: string): Promise<number> =>
  (
    await app!.ctx.db.execute<{ n: number }>(sql`
      select count(*)::int as n from events
      where type = ${type} and (${workItemId ?? null}::uuid is null or work_item_id = ${workItemId ?? null}::uuid)`)
  ).rows[0]!.n;

const itemId = async (key: string): Promise<string> =>
  (await app!.ctx.db.execute<{ id: string }>(sql`select id from work_items where external_key = ${key}`))
    .rows[0]!.id;

/** Time passes: the item last changed `minutes` ago (the resume pass waits 2 quiet minutes). */
const quietSince = (id: string, at: Date) =>
  app!.ctx.db.execute(sql`update work_items set updated_at = ${at} where id = ${id}`);

const supervisorJobs = async (id: string) =>
  (
    await app!.ctx.db.execute<{ state: string }>(sql`
      select state::text as state from pgboss.job where name = 'supervisor' and data->>'workItemId' = ${id}
      order by created_on`)
  ).rows.map((r) => r.state);

const issue = (title: string) =>
  app!.tracker.openIssue({ title, body: 'greet(name) returns "Hello, <name>!"', labels: ['factory'] });

describe('several factories, and work that stalls (0033)', () => {
  it('claims an issue with its picked-up comment, and leaves issues another factory has', async () => {
    const { projectId, reconcile } = await start();
    const t = app!.tracker;
    const mine = issue('Mine');
    const claimed = issue('Claimed by the Windows factory');
    t.comment(claimed.externalId, renderClaim(OTHER), 'factory-bot');
    const legacy = issue('Worked by a factory from before claims');
    t.comment(legacy.externalId, renderPickedUp({ externalKey: legacy.externalKey }), 'factory-bot');
    const fake = issue('A claim by someone without write access');
    t.comment(fake.externalId, renderClaim(OTHER), 'mallory');
    await reconcile();

    await waitFor(
      async () => (await workItemState(app!, projectId, mine.externalKey)) === 'awaiting_approval',
      {
        what: 'mine done',
        timeoutMs: 90_000,
      },
    );
    expect(await workItemState(app!, projectId, fake.externalKey)).not.toBeNull();
    expect(await workItemState(app!, projectId, claimed.externalKey)).toBeNull();
    expect(await workItemState(app!, projectId, legacy.externalKey)).toBeNull();

    // The picked-up comment carries the claim, and later edits of it (triage) keep it.
    const first = t.commentsOn(mine.externalId)[0]!;
    const m = parseMarker(first.body)!;
    expect(m).toMatchObject({ kind: 'status', attrs: { step: 'picked_up', by: expect.any(String) } });
    expect(m.attrs.claim).toMatch(/^[0-9a-f]{12}$/);
    expect(first.body).toContain('**Triage:**');
    expect(t.commentsOn(mine.externalId).filter((c) => c.body.includes('picked up'))).toHaveLength(1);
    expect(await count('work_item.claimed', await itemId(mine.externalKey))).toBe(1);

    const ignored = await app!.ctx.db.execute<{ error: string }>(
      sql`select error from inbound_events where error like 'ignored: %claim%' or error like 'ignored: another factory%'`,
    );
    expect(ignored.rows.map((r) => r.error).sort()).toEqual([
      'ignored: another factory works it (factory comments, no claim)',
      `ignored: claimed by factory win-box (${OTHER.id})`,
    ]);
    // Nothing was written to the other factories' issues.
    expect(t.commentsOn(claimed.externalId)).toHaveLength(1);
    expect(t.commentsOn(legacy.externalId)).toHaveLength(1);
  });

  it('two factories claiming at once: the later one turns its comment into a note and leaves', async () => {
    const { projectId, reconcile } = await start();
    const t = app!.tracker;
    const raced = issue('Raced');
    // The other factory's claim lands just before ours.
    const apply = t.apply.bind(t);
    t.apply = async (op) => {
      if (op.op === 'comment.upsert' && !op.existing && String(op.issue) === raced.externalId)
        t.comment(raced.externalId, renderClaim(OTHER), 'factory-bot');
      return apply(op);
    };
    await reconcile();
    await waitFor(async () => t.commentsOn(raced.externalId).some((c) => c.body.includes('leaves')), {
      what: 'the yield note',
    });
    expect(await workItemState(app!, projectId, raced.externalKey)).toBeNull();
    const [theirs, ours] = t.commentsOn(raced.externalId);
    expect(parseMarker(theirs!.body)?.attrs.instance).toBe(OTHER.id);
    expect(ours!.body).toContain(`leaves ${raced.externalKey} to factory \`win-box\``);
    expect(parseMarker(ours!.body)?.attrs.claim).toBeUndefined();
  });

  it('resumes planning whose job failed once the item is quiet and no process holds a live run of it', async () => {
    const flaky = flakySupervisor(1);
    const { projectId, reconcile } = await start(flaky.supervisor);
    const i = issue('Plan me');
    await reconcile();
    const id = await waitFor(async () =>
      (await workItemState(app!, projectId, i.externalKey)) === 'planning' ? itemId(i.externalKey) : null,
    );
    await waitFor(async () => (await supervisorJobs(id)).at(-1) === 'failed', {
      what: 'the failed plan job',
    });

    // Fresh: nothing is resumed yet.
    await reconcile();
    expect(await count('work_item.resumed', id)).toBe(0);

    // Docs/decisions/0085: quiet, but another process holds a live run of the item: still nothing is resumed.
    const other = newId();
    await app!.ctx.db.insert(runs).values({
      id: other,
      workItemId: id,
      kind: 'supervisor',
      roleId: 'supervisor',
      roleVersion: 1,
      harness: 'claude_code',
      harnessVersion: 'x',
      argv: [],
      status: 'running',
      cycle: 0,
      startedAt: new Date(Date.now() - 5 * 60_000),
      leaseOwner: 'another-process',
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await quietSince(id, new Date(Date.now() - 5 * 60_000));
    await reconcile();
    expect(await count('work_item.resumed', id)).toBe(0);
    // That process died: its lease lapses, and the item resumes.
    await app!.ctx.db
      .update(runs)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(runs.id, other));
    await quietSince(id, new Date(Date.now() - 5 * 60_000));
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'awaiting_approval', {
      what: 'awaiting_approval',
      timeoutMs: 90_000,
    });
    const resumed = await app!.ctx.db.execute<{ data: { state: string; steps: string[] } }>(
      sql`select data from events where type = 'work_item.resumed' and work_item_id = ${id}`,
    );
    expect(resumed.rows.map((r) => r.data)).toEqual([
      expect.objectContaining({ state: 'planning', steps: ['plan'] }),
    ]);
    expect(flaky.calls()).toBe(2);
  });

  it('escalates an item that does not move after three resumes, and /factory retry starts over', async () => {
    const flaky = flakySupervisor(4);
    const { projectId, reconcile } = await start(flaky.supervisor);
    const i = issue('Never plans');
    await reconcile();
    const id = await waitFor(async () =>
      (await workItemState(app!, projectId, i.externalKey)) === 'planning' ? itemId(i.externalKey) : null,
    );
    const at = new Date(Date.now() - 5 * 60_000);
    for (let n = 1; n <= 3; n++) {
      await waitFor(async () => (await supervisorJobs(id)).at(-1) === 'failed', { what: `failed job ${n}` });
      await quietSince(id, at);
      await reconcile();
      expect(await count('work_item.resumed', id)).toBe(n);
    }
    await waitFor(async () => (await supervisorJobs(id)).at(-1) === 'failed', { what: 'failed job 4' });
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'escalated', {
      what: 'escalated',
    });
    expect(flaky.calls()).toBe(4);
    await waitFor(async () =>
      app!.tracker.commentsOn(i.externalId).some((c) => c.body.includes('resumed 3 times and nothing moved')),
    );

    // A person retries: back to planning, and the fifth plan call works.
    app!.tracker.comment(i.externalId, '/factory retry', 'alice');
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'planning', {
      what: 'planning again',
    });
    await waitFor(async () => (await supervisorJobs(id)).length === 4);
    await quietSince(id, new Date(Date.now() - 5 * 60_000));
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'awaiting_approval', {
      what: 'awaiting_approval',
      timeoutMs: 90_000,
    });
  });

  it('an item from before claims stands down quietly when another factory claimed the issue first', async () => {
    const flaky = flakySupervisor(1);
    const { projectId, reconcile } = await start(flaky.supervisor);
    const t = app!.tracker;
    const i = issue('Picked up by both');
    await reconcile();
    const id = await waitFor(async () =>
      (await workItemState(app!, projectId, i.externalKey)) === 'planning' ? itemId(i.externalKey) : null,
    );
    // Make it an item from before claims: no recorded claim, a picked-up comment without one. The other factory
    // claimed the issue earlier.
    await app!.ctx.db.execute(
      sql`delete from events where type = 'work_item.claimed' and work_item_id = ${id}`,
    );
    const ours = t.commentsOn(i.externalId)[0]!;
    t.comments.get(ours.id)!.body = renderPickedUp({ externalKey: i.externalKey });
    t.comments.set('c0', {
      id: 'c0',
      issue: i.externalId,
      author: 'factory-bot',
      authorIsBot: true,
      body: renderClaim(OTHER),
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const before = t.commentsOn(i.externalId).length;
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'cancelled', {
      what: 'cancelled',
    });
    expect(await count('work_item.yielded', id)).toBe(1);
    // No "stopped work" comment, no status on the other factory's issue.
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.commentsOn(i.externalId)).toHaveLength(before);
  });

  it('an item from before claims claims its issue when nobody else has', async () => {
    const { projectId, reconcile } = await start();
    const t = app!.tracker;
    const i = issue('Old item');
    await reconcile();
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'awaiting_approval', {
      timeoutMs: 90_000,
    });
    const id = await itemId(i.externalKey);
    await app!.ctx.db.execute(
      sql`delete from events where type = 'work_item.claimed' and work_item_id = ${id}`,
    );
    const ours = t.commentsOn(i.externalId)[0]!;
    t.comments.get(ours.id)!.body = renderPickedUp({ externalKey: i.externalKey });
    await reconcile();
    expect(await count('work_item.claimed', id)).toBe(1);
    expect(t.commentsOn(i.externalId).filter((c) => parseMarker(c.body)?.kind === 'claim')).toHaveLength(1);
    expect(await workItemState(app!, projectId, i.externalKey)).toBe('awaiting_approval');
  });

  it('on restart, fails jobs a dead process left active, so their work runs again at once', async () => {
    const flaky = flakySupervisor(1);
    const { projectId, reconcile } = await start(flaky.supervisor);
    const i = issue('Interrupted plan');
    await reconcile();
    const id = await waitFor(async () =>
      (await workItemState(app!, projectId, i.externalKey)) === 'planning' ? itemId(i.externalKey) : null,
    );
    await waitFor(async () => (await supervisorJobs(id)).at(-1) === 'failed');
    // Docs/decisions/0085: a live process's job (its heartbeat fresh) is left to it.
    await app!.ctx.db.execute(sql`
      update pgboss.job set state = 'active', started_on = now(), heartbeat_on = now()
      where name = 'supervisor' and data->>'workItemId' = ${id}`);
    await recover(app!.ctx);
    expect(await supervisorJobs(id)).toContain('active');
    // As if the process died mid-plan: its job still reads active and holds the singleton key, its heartbeat lapsed.
    await app!.ctx.db.execute(sql`
      update pgboss.job set heartbeat_on = now() - interval '5 minutes', started_on = now() - interval '6 minutes'
      where name = 'supervisor' and data->>'workItemId' = ${id}`);
    await recover(app!.ctx);
    await waitFor(async () => (await workItemState(app!, projectId, i.externalKey)) === 'awaiting_approval', {
      what: 'awaiting_approval',
      timeoutMs: 90_000,
    });
    expect(flaky.calls()).toBe(2);
  });
});
