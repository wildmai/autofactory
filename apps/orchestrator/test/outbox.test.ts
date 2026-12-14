import { events, type Database, newId, outbox, projects, trackerLinks } from '@factory/db';
import { eq } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { FakeTracker, TrackerHttpError } from '@factory/trackers';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ATTEMPTS,
  OUTAGE_ATTEMPTS,
  OutboxSender,
  enqueueOutbox,
  isOutage,
  linkRef,
  reviveOutbox,
} from '../src/outbox';

let database: Database;
let tracker: FakeTracker;
let clock = 0;
let projectId: string;
const sender = () =>
  new OutboxSender(database.db, async () => tracker, pino({ level: 'silent' }), {
    now: () => clock,
    minIntervalMs: 1000,
  });

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  tracker = new FakeTracker();
  clock = Date.now() + 5_000;
  projectId = newId();
  await database.db.insert(projects).values({ id: projectId, slug: 'p', name: 'p', config: {} });
});

async function drain(s: OutboxSender, passes = 20) {
  for (let i = 0; i < passes; i++) {
    clock += 1100;
    await s.pass();
  }
}

describe('outbox', () => {
  it('sends independent targets concurrently and excludes another sender', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const issue = tracker.openIssue({ title: 'item' });
    for (const provider of ['github', 'linear'] as const)
      await enqueueOutbox(database.db, {
        projectId,
        provider,
        idempotencyKey: provider,
        op: { op: 'comment.upsert', issue: issue.externalId, body: provider },
      });
    const s = new OutboxSender(
      database.db,
      async (_, provider) => {
        seen.push(provider);
        await gate;
        return tracker;
      },
      pino({ level: 'silent' }),
      { now: () => clock },
    );
    const first = s.pass();
    try {
      await vi.waitFor(() => expect(seen.sort()).toEqual(['github', 'linear']));
      expect(await sender().pass()).toBe(0);
    } finally {
      release();
      await first;
    }
    expect(tracker.ops).toHaveLength(2);
  });

  it('drops a duplicate idempotency key', async () => {
    const op = { op: 'comment.upsert' as const, issue: '1', body: 'x' };
    await enqueueOutbox(database.db, { projectId, provider: 'github', op, idempotencyKey: 'k' });
    await enqueueOutbox(database.db, { projectId, provider: 'github', op, idempotencyKey: 'k' });
    expect(await database.db.select().from(outbox)).toHaveLength(1);
  });

  it('sends in order, one per second per target, and edits linked comments in place', async () => {
    const issue = tracker.openIssue({ title: 'i' });
    const link = { entityType: 'phase_comment', entityId: newId() };
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      op: { op: 'comment.upsert', issue: issue.externalId, body: 'v1' },
      idempotencyKey: 'a',
      link,
    });
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      op: { op: 'comment.upsert', issue: issue.externalId, body: 'v2' },
      idempotencyKey: 'b',
      link,
    });
    const s = sender();
    await s.pass();
    await s.pass(); // same second: rate limited
    expect(tracker.ops).toHaveLength(1);
    await drain(s, 2);
    expect(tracker.commentsOn(issue.externalId).map((c) => c.body)).toEqual(['v2']);
    expect((tracker.ops[1] as { existing?: string }).existing).toBeTruthy();
  });

  it('resolves link placeholders once the referenced entity exists', async () => {
    const parent = tracker.openIssue({ title: 'parent' });
    const taskId = newId();
    // The sub-issue link is enqueued first but must wait for the task issue to exist.
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      idempotencyKey: 'create',
      link: { entityType: 'task', entityId: taskId },
      op: { op: 'issue.create', title: 'task', body: '', labels: ['factory:task'] },
    });
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      idempotencyKey: 'link',
      op: { op: 'subissue.link', parent: parent.externalId, child: linkRef('task', taskId) },
    });
    await drain(sender(), 4);
    const [l] = await database.db.select().from(trackerLinks).where(eq(trackerLinks.entityId, taskId));
    expect(tracker.issues.get(parent.externalId)!.subIssues).toEqual([l!.externalId]);
  });

  it('marks a refused request dead after 8 attempts with an attention event', async () => {
    tracker.failNext = 100;
    tracker.failError = new TrackerHttpError('gh api: HTTP 422 Validation Failed', 422);
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      op: { op: 'issue.close', issue: '1', reason: 'completed' },
      idempotencyKey: 'x',
    });
    const s = sender();
    for (let i = 0; i < 40; i++) {
      clock += 10 * 60_000;
      await s.pass();
    }
    const [row] = await database.db.select().from(outbox);
    expect(row).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS });
    const ev = await database.db.select().from(events);
    expect(ev.map((e) => e.type).sort()).toEqual(['attention.changed', 'outbox.failed']);
  });

  it('keeps retrying through an outage for a day, says so once, and revives dead writes (0059)', async () => {
    tracker.failNext = 1_000;
    for (const err of [new Error('connect ETIMEDOUT'), new TrackerHttpError('HTTP 502', 502)])
      expect(isOutage(err)).toBe(true);
    expect(isOutage(new TrackerHttpError('HTTP 404', 404))).toBe(false);
    const issue = tracker.openIssue({ title: 'i' });
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      op: { op: 'issue.close', issue: issue.externalId, reason: 'completed' },
      idempotencyKey: 'x',
    });
    const s = sender();
    const run = async (n: number) => {
      for (let i = 0; i < n; i++) {
        clock += 10 * 60_000;
        await s.pass();
      }
    };
    await run(20);
    expect((await database.db.select().from(outbox))[0]).toMatchObject({ status: 'failed', attempts: 20 });
    const said = (await database.db.select().from(events)).filter((e) => e.type === 'attention.changed');
    expect(said).toHaveLength(1);
    expect(String((said[0]!.data as { reason: string }).reason)).toContain('keeps retrying');

    await run(OUTAGE_ATTEMPTS);
    const [dead] = await database.db.select().from(outbox);
    expect(dead).toMatchObject({ status: 'dead', attempts: OUTAGE_ATTEMPTS });

    tracker.failNext = 0;
    expect(await reviveOutbox(database.db, { projectId, provider: 'github' })).toBe(1);
    expect(await reviveOutbox(database.db, { projectId, provider: 'github' })).toBe(0);
    await run(1);
    expect((await database.db.select().from(outbox))[0]).toMatchObject({ status: 'sent' });
  });

  it('recovers after a transient failure', async () => {
    tracker.failNext = 1;
    const issue = tracker.openIssue({ title: 'i' });
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      op: { op: 'comment.upsert', issue: issue.externalId, body: 'hi' },
      idempotencyKey: 'x',
    });
    const s = sender();
    await s.pass();
    expect((await database.db.select().from(outbox))[0]).toMatchObject({ status: 'failed', attempts: 1 });
    clock += 5_000;
    await s.pass();
    expect((await database.db.select().from(outbox))[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });
});

describe('link text placeholders', () => {
  it('puts the PR URL into a comment enqueued after the PR', async () => {
    const { linkText } = await import('../src/outbox');
    const issue = tracker.openIssue({ title: 'i' });
    const wi = newId();
    // Callers enqueue in dependency order: FIFO per target means a reference to a later row would wait forever.
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      idempotencyKey: 'p',
      link: { entityType: 'pr', entityId: wi },
      op: {
        op: 'pr.upsert',
        head: 'h',
        base: 'main',
        title: 't',
        body: 'b',
        draft: true,
        issue: issue.externalId,
      },
    });
    await enqueueOutbox(database.db, {
      projectId,
      provider: 'github',
      idempotencyKey: 'c',
      op: { op: 'comment.upsert', issue: issue.externalId, body: `PR: ${linkText('pr', wi)}` },
    });
    await drain(sender(), 3);
    expect(tracker.commentsOn(issue.externalId)[0]!.body).toBe('PR: https://fake.tracker/pull/2');
  });
});
