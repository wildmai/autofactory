// Docs/decisions/0059: probes, heals, and giving up so the service manager restarts the process.
import { events, type Database, newId, projects } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Watchdog, databaseProbe } from '../src/watchdog';

let database: Database;
beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  await database.db.insert(projects).values({ id: newId(), slug: 'p', name: 'P', config: {} });
});

const logger = pino({ level: 'silent' });

describe('watchdog', () => {
  it('heals a part that is down, and records when it is back', async () => {
    let up = true;
    const heal = vi.fn(async () => {
      up = true;
    });
    let now = 0;
    const dog = new Watchdog(
      [
        {
          name: 'database',
          check: async () => {
            if (!up) throw new Error('connection refused');
          },
          heal,
          giveUpAfterMs: 120_000,
        },
      ],
      logger,
      database.db,
      { now: () => now, onGiveUp: () => {} },
    );
    expect(await dog.tick()).toEqual([]);
    up = false;
    now = 15_000;
    expect(await dog.tick()).toEqual(['database']);
    expect(heal).toHaveBeenCalledTimes(1);
    now = 30_000;
    expect(await dog.tick()).toEqual([]);
    const types = (await database.db.select().from(events)).map((e) => [e.type, e.data]);
    expect(types).toEqual([
      ['watchdog.healed', { probe: 'database' }],
      ['watchdog.recovered', { probe: 'database', down_ms: 15_000 }],
    ]);
  });

  it('gives up on a part it cannot heal, so the process can be restarted', async () => {
    const onGiveUp = vi.fn();
    let now = 0;
    const dog = new Watchdog(
      [
        {
          name: 'database',
          check: async () => {
            throw new Error('down');
          },
          giveUpAfterMs: 60_000,
        },
      ],
      logger,
      null,
      { now: () => now, onGiveUp },
    );
    for (now = 0; now < 60_000; now += 15_000) await dog.tick();
    expect(onGiveUp).not.toHaveBeenCalled();
    now = 60_000;
    await dog.tick();
    expect(onGiveUp).toHaveBeenCalledWith('database', expect.any(Error));
  });

  it('probes the database with a query', async () => {
    await expect(databaseProbe(database.db).check()).resolves.toBeUndefined();
  });
});
