import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client';
import {
  events,
  SecretBox,
  SecretStore,
  appendEvent,
  createDb,
  judgments,
  migrateDown,
  migrateUp,
  newId,
  outbox,
  projects,
} from '../src/index';
import { TEST_DATABASE_URL, resetTestDb } from '../src/testing';

let database: Database;
beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});

async function tableNames(): Promise<string[]> {
  const r = await database.db.execute<{ tablename: string }>(
    sql.raw(`select tablename from pg_tables where schemaname='public' order by 1`),
  );
  return r.rows.map((x) => x.tablename);
}

describe('migrations', () => {
  it('creates every table from section 5', async () => {
    expect(await tableNames()).toEqual(
      [
        'bindings',
        // docs/decisions/0054
        'channel_messages',
        'channel_threads',
        'check_cache',
        'checks',
        'commands',
        'decisions',
        'events',
        'harness_limits',
        // docs/decisions/0028
        'findings',
        'inbound_events',
        'judgments',
        // docs/decisions/0085
        'lane_leases',
        'outbox',
        'plans',
        // docs/decisions/0048
        'preferences',
        'projects',
        'role_versions',
        'roles',
        'runs',
        'schedules',
        'secrets',
        'tasks',
        // docs/decisions/0083
        'timers',
        // docs/decisions/0080
        'tool_approvals',
        'tracker_links',
        'work_items',
      ].sort(),
    );
  });

  it('migrates down to nothing and back up again', async () => {
    await migrateDown(database.db);
    expect(await tableNames()).toEqual([]);
    await migrateUp(database.db);
    expect((await tableNames()).length).toBe(27);
  });
});

describe('ledger helpers', () => {
  it('generates UUID v7 ids that sort by time', () => {
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(a < b).toBe(true);
  });

  it('appends events with increasing ids', async () => {
    const projectId = newId();
    const one = await appendEvent(database.db, { projectId, type: 'test', data: { n: 1 } });
    const two = await appendEvent(database.db, { projectId, type: 'test', data: { n: 2 } });
    expect(two).toBeGreaterThan(one);
    const rows = await database.db.select().from(events).where(eq(events.projectId, projectId));
    expect(rows.map((r) => r.data)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('drops NUL characters that Postgres refuses in event data (0034)', async () => {
    const projectId = newId();
    await appendEvent(database.db, {
      projectId,
      type: 'run.log',
      data: { text: 'bin\u0000ary', nested: [{ out: '\u0000x' }], n: 1 },
    });
    const [row] = await database.db.select().from(events).where(eq(events.projectId, projectId));
    expect(row!.data).toEqual({ text: 'binary', nested: [{ out: 'x' }], n: 1 });
  });

  it('outbox idempotency keys are unique', async () => {
    const projectId = newId();
    await database.db
      .insert(projects)
      .values({ id: projectId, slug: `p-${projectId}`, name: 'p', config: {} });
    const row = {
      projectId,
      provider: 'github' as const,
      op: 'comment.upsert',
      payload: {},
      idempotencyKey: `k-${projectId}`,
    };
    await database.db.insert(outbox).values({ id: newId(), ...row });
    const again = await database.db
      .insert(outbox)
      .values({ id: newId(), ...row })
      .onConflictDoNothing()
      .returning();
    expect(again).toEqual([]);
  });

  it('judgments_cache is unique only for source = jev', async () => {
    const projectId = newId();
    await database.db
      .insert(projects)
      .values({ id: projectId, slug: `j-${projectId}`, name: 'p', config: {} });
    const base = {
      projectId,
      checkpoint: 'intake.triage',
      catalogVersion: 3,
      modelRequested: 'jev-1.13.0',
      stateHash: 'h',
      request: {},
      answers: {},
      route: 'auto' as const,
    };
    await database.db.insert(judgments).values({ id: newId(), ...base, source: 'jev' });
    await database.db.insert(judgments).values({ id: newId(), ...base, source: 'cache' });
    await database.db.insert(judgments).values({ id: newId(), ...base, source: 'cache' });
    await expect(
      database.db.insert(judgments).values({ id: newId(), ...base, source: 'jev' }),
    ).rejects.toThrow();
  });
});

describe('secrets', () => {
  const key = Buffer.alloc(32, 7).toString('base64');

  it('round-trips and never stores plaintext', async () => {
    const store = new SecretStore(database.db, await SecretBox.fromBase64(key));
    const id = await store.put('github-token', 'ghp_secret_value');
    expect(await store.get('github-token')).toBe('ghp_secret_value');
    expect(await store.getById(id)).toBe('ghp_secret_value');
    const raw = await database.db.execute<{ c: Buffer }>(
      sql`select ciphertext as c from secrets where id = ${id}`,
    );
    expect(raw.rows[0]!.c.toString('latin1')).not.toContain('ghp_secret_value');
  });

  it('rotates in place under the same id', async () => {
    const store = new SecretStore(database.db, await SecretBox.fromBase64(key));
    const id1 = await store.put('rotating', 'a');
    const id2 = await store.put('rotating', 'b');
    expect(id2).toBe(id1);
    expect(await store.get('rotating')).toBe('b');
  });

  it('rejects a key of the wrong size and a wrong key', async () => {
    await expect(SecretBox.fromBase64(Buffer.alloc(16).toString('base64'))).rejects.toThrow(/32 bytes/);
    const sealed = (await SecretBox.fromBase64(key)).seal('x');
    const other = await SecretBox.fromBase64(Buffer.alloc(32, 9).toString('base64'));
    expect(() => other.open(sealed)).toThrow();
  });
});

it('uses the test database', () => {
  expect(TEST_DATABASE_URL).toContain('factory_test');
  expect(createDb).toBeTypeOf('function');
});
