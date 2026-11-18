// Docs/decisions/0085: runs hold leases; liveness and kills are read from the database, whichever process holds a run.
import { type Database, eq, laneLeases, newId, projects, runs, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Lanes } from '../src/jobs/lanes';
import {
  LEASE_MS,
  type LeaseHolder,
  hasLiveRun,
  releaseOwner,
  renewLeases,
  requestKill,
  tryLane,
} from '../src/leases';

let database: Database;
let itemId: string;

async function run(o: { leaseUntil?: Date | null; startedAt?: Date; status?: 'running' | 'succeeded' } = {}) {
  const id = newId();
  await database.db.insert(runs).values({
    id,
    workItemId: itemId,
    kind: 'worker',
    roleId: 'backend',
    roleVersion: 1,
    harness: 'claude_code',
    harnessVersion: '1',
    cycle: 1,
    argv: [],
    status: o.status ?? 'running',
    startedAt: o.startedAt ?? new Date(),
    leaseUntil: o.leaseUntil ?? null,
  } as typeof runs.$inferInsert);
  return id;
}

/** A process's run registry: the runs it executes, and the ones it aborted. */
function holder(ids: string[]): LeaseHolder & { aborted: string[] } {
  const aborted: string[] = [];
  return {
    aborted,
    liveIds: () => ids,
    abort: (id) => {
      if (!ids.includes(id)) return false;
      aborted.push(id);
      return true;
    },
  };
}

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  const projectId = newId();
  const config = parseFactoryConfig({
    project: { slug: 'site', name: 'Site', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
  });
  await database.db.insert(projects).values({ id: projectId, slug: 'site', name: 'Site', config });
  itemId = newId();
  await database.db.insert(workItems).values({
    id: itemId,
    projectId,
    provider: 'github',
    externalId: '1',
    externalKey: 'GH #1',
    url: 'u',
    title: 't',
    body: 'b',
    author: 'alice',
    state: 'in_progress',
  });
});

describe('run leases', () => {
  const now = new Date();
  const old = new Date(now.getTime() - 10 * 60_000);

  it('a run is live while its lease holds, or just after it started; a lapsed lease is not live', async () => {
    expect(await hasLiveRun(database.db, itemId, now)).toBe(false);
    const lapsed = await run({ startedAt: old, leaseUntil: new Date(now.getTime() - 1000) });
    expect(await hasLiveRun(database.db, itemId, now)).toBe(false);
    // Started a moment ago, before its first renewal.
    const fresh = await run({ startedAt: new Date(now.getTime() - 5000) });
    expect(await hasLiveRun(database.db, itemId, now)).toBe(true);
    await database.db.delete(runs).where(eq(runs.id, fresh));
    // Renewed by the process that holds it.
    await renewLeases(database.db, 'other-process', holder([lapsed]), now);
    const [row] = await database.db.select().from(runs).where(eq(runs.id, lapsed));
    expect(row!.leaseOwner).toBe('other-process');
    expect(+row!.leaseUntil! - +now).toBe(LEASE_MS);
    expect(await hasLiveRun(database.db, itemId, now)).toBe(true);
    // A finished run is never live, whatever its lease says.
    await database.db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, lapsed));
    expect(await hasLiveRun(database.db, itemId, now)).toBe(false);
  });

  it('a kill request reaches the run in whichever process holds it', async () => {
    const mine = await run();
    const theirs = await run();
    const me = holder([mine]);
    const them = holder([theirs]);
    expect(await requestKill(database.db, { workItemId: itemId })).toBe(2);
    // Asked again, nothing new is marked.
    expect(await requestKill(database.db, { workItemId: itemId })).toBe(0);
    expect(await renewLeases(database.db, 'me', me)).toBe(1);
    expect(await renewLeases(database.db, 'them', them)).toBe(1);
    expect(me.aborted).toEqual([mine]);
    expect(them.aborted).toEqual([theirs]);
    expect(await requestKill(database.db, {})).toBe(0);
  });
});

describe('lanes across processes', () => {
  it('holds a lane to its capacity across two processes, and gives every slot back', async () => {
    const one = new Lanes({ db: database.db, owner: 'one', pollMs: 50 });
    const two = new Lanes({ db: database.db, owner: 'two', pollMs: 50 });
    const live = new Map<string, number>();
    const most = new Map<string, number>();
    const job = (lanes: Lanes, key: string, capacity: number) =>
      lanes.run(key, capacity, async () => {
        live.set(key, (live.get(key) ?? 0) + 1);
        most.set(key, Math.max(most.get(key) ?? 0, live.get(key)!));
        await new Promise((r) => setTimeout(r, 120));
        live.set(key, live.get(key)! - 1);
      });
    await Promise.all([
      ...[1, 2, 3].flatMap(() => [job(one, 'interact:conv-1', 1), job(two, 'interact:conv-1', 1)]),
      ...[1, 2, 3].flatMap(() => [job(one, 'checks:p', 2), job(two, 'checks:p', 2)]),
    ]);
    expect(most.get('interact:conv-1')).toBe(1);
    expect(most.get('checks:p')).toBe(2);
    expect(await database.db.select().from(laneLeases)).toEqual([]);
  });

  it("takes over a slot whose holder's lease lapsed, never a live one", async () => {
    const now = new Date();
    expect(await tryLane(database.db, 'integrate:p', 1, 'dead', now)).toBe(0);
    expect(await tryLane(database.db, 'integrate:p', 1, 'me', now)).toBeNull();
    // The holder's process died: nothing renews its lease.
    const later = new Date(now.getTime() + LEASE_MS + 1000);
    expect(await tryLane(database.db, 'integrate:p', 1, 'me', later)).toBe(0);
    const [row] = await database.db.select().from(laneLeases);
    expect(row).toMatchObject({ lane: 'integrate:p', owner: 'me' });
    // A live holder's renewal keeps it.
    const muchLater = new Date(later.getTime() + LEASE_MS - 1000);
    await renewLeases(
      database.db,
      'me',
      { liveIds: () => [], abort: () => false, heldSlots: () => [{ lane: 'integrate:p', slot: 0 }] },
      muchLater,
    );
    expect(
      await tryLane(database.db, 'integrate:p', 1, 'other', new Date(muchLater.getTime() + 5000)),
    ).toBeNull();
  });

  it('renews only the slots its jobs hold: one whose release failed lapses (0086)', async () => {
    const now = new Date();
    expect(await tryLane(database.db, 'interact:c', 1, 'me', now)).toBe(0);
    // The job ended but its release failed: no job holds the slot, so it is not renewed.
    const soon = new Date(now.getTime() + 30_000);
    await renewLeases(
      database.db,
      'me',
      { liveIds: () => [], abort: () => false, heldSlots: () => [] },
      soon,
    );
    expect(
      await tryLane(database.db, 'interact:c', 1, 'other', new Date(now.getTime() + LEASE_MS + 1000)),
    ).toBe(0);
  });
});

describe('leases and the work of a process that died (0086)', () => {
  it("skips work that is not a run (a task's checks) and aborts a run another process gave up on", async () => {
    const live = await run();
    const given = await run();
    const me = holder([live, given, 'checks:some-task']);
    await database.db.update(runs).set({ status: 'failed', error: 'run_lost' }).where(eq(runs.id, given));
    expect(await renewLeases(database.db, 'me', me)).toBe(1);
    expect(me.aborted).toEqual([given]);
    const [row] = await database.db.select().from(runs).where(eq(runs.id, live));
    expect(row!.leaseOwner).toBe('me');
  });

  it("on a clean stop, its runs' leases end and its lane slots are given back", async () => {
    const id = await run();
    await renewLeases(database.db, 'me', holder([id]));
    expect(await hasLiveRun(database.db, itemId)).toBe(true);
    expect(await tryLane(database.db, 'act:p', 1, 'me')).toBe(0);
    await releaseOwner(database.db, 'me');
    expect(await hasLiveRun(database.db, itemId)).toBe(false);
    expect(await database.db.select().from(laneLeases)).toEqual([]);
  });

  it('reads leases against the database clock when no time is given', async () => {
    // A lease that held a minute ago by this host's clock, and lapsed by the database's.
    await run({ startedAt: new Date(Date.now() - 600_000), leaseUntil: new Date(Date.now() - 1000) });
    expect(await hasLiveRun(database.db, itemId)).toBe(false);
    expect(await hasLiveRun(database.db, itemId, new Date(Date.now() - 60_000))).toBe(true);
  });
});
