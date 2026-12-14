import { type Database, withTx } from '@factory/db';
import { TEST_DATABASE_URL, resetTestDb } from '@factory/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOB_HEARTBEAT_SECONDS, type LostJob, PgBossQueue, QUEUES, lostJobLogger } from '../src/jobs/queue';

let database: Database;
let queue: PgBossQueue;
/** Docs/decisions/0085: a second process on the same database. */
let b: PgBossQueue;
beforeAll(async () => {
  database = await resetTestDb();
  queue = new PgBossQueue(TEST_DATABASE_URL, { pollingIntervalSeconds: 0.5 });
  await queue.start();
  b = new PgBossQueue(TEST_DATABASE_URL, { pollingIntervalSeconds: 0.5 });
  await b.start();
});
afterAll(async () => {
  await b.stop();
  await queue.stop();
  await database.close();
});

const waitFor = async (fn: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe('PgBossQueue', () => {
  it('leaves a saturated project queued while another project starts', async () => {
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await queue.work<{ id: string }>('checker', { concurrency: 2 }, async ({ id }) => {
      seen.push(id);
      await gate;
    });
    try {
      await queue.send('checker', { id: 'first' }, { singletonKey: 'first', projectId: 'a' });
      await waitFor(() => seen.length === 1);
      await queue.send('checker', { id: 'blocked' }, { singletonKey: 'blocked', projectId: 'a' });
      await queue.send('checker', { id: 'other' }, { singletonKey: 'other', projectId: 'b' });
      await waitFor(() => seen.length === 2);
      expect(seen).toEqual(['first', 'other']);
    } finally {
      release();
    }
    await waitFor(() => seen.length === 3);
  });

  it('drops a duplicate singleton key while the first job is queued', async () => {
    await queue.send('kill', { n: 1 }, { singletonKey: 'k1' });
    await queue.send('kill', { n: 2 }, { singletonKey: 'k1' });
    const seen: number[] = [];
    await queue.work<{ n: number }>('kill', { concurrency: 1 }, async (d) => {
      seen.push(d.n);
    });
    await waitFor(() => seen.length >= 1);
    await new Promise((r) => setTimeout(r, 1200));
    expect(seen).toEqual([1]);
  });

  it('sends inside a transaction and forgets the job on rollback', async () => {
    const seen: string[] = [];
    await queue.work<{ id: string }>('tick', { concurrency: 1 }, async (d) => {
      seen.push(d.id);
    });
    await expect(
      withTx(database.pool, async (tx) => {
        await queue.send('tick', { id: 'rolled-back' }, { singletonKey: 'a', tx });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    await withTx(database.pool, async (tx) => {
      await queue.send('tick', { id: 'committed' }, { singletonKey: 'b', tx });
    });
    await waitFor(() => seen.length >= 1);
    await new Promise((r) => setTimeout(r, 1000));
    expect(seen).toEqual(['committed']);
  });
});

const sql = (q: string) =>
  (queue as unknown as { boss: { getDb(): { executeSql(q: string): Promise<{ rows: unknown[] }> } } }).boss
    .getDb()
    .executeSql(q);

// Docs/decisions/0085: every queue's jobs hold a lease (a heartbeat).
describe('job leases', () => {
  it('gives every queue a heartbeat, and tells a fresh heartbeat from a lapsed one', async () => {
    const queues = (await sql('select name, heartbeat_seconds from pgboss.queue')).rows as Array<{
      name: string;
      heartbeat_seconds: number | null;
    }>;
    for (const name of QUEUES)
      expect(queues.find((q) => q.name === name)?.heartbeat_seconds, name).toBe(JOB_HEARTBEAT_SECONDS);

    await queue.send('verify', { bindingId: 'x' }, { singletonKey: 'lease-test' });
    await sql(
      "update pgboss.job set state = 'active', started_on = now(), heartbeat_on = now() where name = 'verify'",
    );
    expect((await queue.queued()).find((j) => j.queue === 'verify')).toMatchObject({
      state: 'active',
      alive: true,
    });
    await sql("update pgboss.job set heartbeat_on = now() - interval '5 minutes' where name = 'verify'");
    expect((await b.queued()).find((j) => j.queue === 'verify')).toMatchObject({
      state: 'active',
      alive: false,
    });
    await sql("delete from pgboss.job where name = 'verify'");
  });
});

// Docs/decisions/0087: a job whose claim is lost while its handler runs is reported once, with pg-boss's reason; a
// handler still running when the queue stops is not.
describe('a lost job', () => {
  it('is reported when pg-boss gives its claim up, and not when the queue stops', async () => {
    const lost: LostJob[] = [];
    const c = new PgBossQueue(TEST_DATABASE_URL, {
      pollingIntervalSeconds: 0.5,
      heartbeatRefreshSeconds: 0.5,
      onLost: (j) => lost.push(j),
    });
    await c.start();
    const release: Array<() => void> = [];
    const running: string[] = [];
    await c.work<{ n: number }>('role-test', { concurrency: 2 }, async (_d, job) => {
      running.push(job.id);
      await new Promise<void>((r) => release.push(r));
    });
    await c.send('role-test', { n: 1 }, { singletonKey: 'lost-1' });
    await waitFor(() => running.length === 1);
    // Another process found it dead and failed it: this worker no longer holds its claim.
    const [job] = (await c.queued()).filter((j) => j.id === running[0]);
    await b.failAbandoned([job!], 'test');
    await waitFor(() => lost.length === 1, 5000);
    expect(lost[0]).toMatchObject({
      queue: 'role-test',
      id: running[0],
      reason: expect.stringMatching(/no longer active/),
    });
    release.shift()!();

    // Still running when the queue stops: pg-boss aborts it after the grace period, which is no lost job.
    await c.send('role-test', { n: 2 }, { singletonKey: 'lost-2' });
    await waitFor(() => running.length === 2);
    const stopped = c.stop();
    setTimeout(() => release.shift()?.(), 6_000);
    await stopped;
    await new Promise((r) => setTimeout(r, 200));
    expect(lost).toHaveLength(1);
  }, 30_000);

  it('is said once a minute per queue, quietly for tick', () => {
    const lines: Array<[string, object, string]> = [];
    let t = 0;
    const log = lostJobLogger(
      { warn: (o, m) => lines.push(['warn', o, m]), debug: (o, m) => lines.push(['debug', o, m]) },
      60_000,
      () => t,
    );
    const job = (queue: LostJob['queue'], id: string): LostJob => ({ queue, id, reason: 'r', ranMs: 61_000 });
    log(job('intake', 'a'));
    log(job('intake', 'b'));
    log(job('intake', 'c'));
    log(job('harness', 'd'));
    log(job('tick', 'e'));
    t = 61_000;
    log(job('intake', 'f'));
    expect(lines.map(([level, o]) => [level, (o as { job: string }).job])).toEqual([
      ['warn', 'a'],
      ['warn', 'd'],
      ['debug', 'e'],
      ['warn', 'f'],
    ]);
    expect(lines[0]![2]).toMatch(/may run it again/);
    expect(lines[1]![2]).toMatch(/carries on/);
    expect(lines[3]![1]).toMatchObject({ more_since_last: 2, ran_s: 61 });
  });
});
