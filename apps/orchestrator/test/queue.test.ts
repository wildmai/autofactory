import { type Database, withTx } from '@factory/db';
import { TEST_DATABASE_URL, resetTestDb } from '@factory/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBossQueue } from '../src/jobs/queue';

let database: Database;
let queue: PgBossQueue;
beforeAll(async () => {
  database = await resetTestDb();
  queue = new PgBossQueue(TEST_DATABASE_URL, { pollingIntervalSeconds: 0.5 });
  await queue.start();
});
afterAll(async () => {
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
