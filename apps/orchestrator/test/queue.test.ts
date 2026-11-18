import { type Database, withTx } from '@factory/db';
import { TEST_DATABASE_URL, resetTestDb } from '@factory/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOB_HEARTBEAT_SECONDS, PgBossQueue, QUEUES } from '../src/jobs/queue';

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
