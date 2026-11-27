// Docs/decisions/0085: runs hold leases. Each process renews the leases of the runs it executes and aborts those a kill
// request marked, so liveness and kills are read from the database, whichever process holds the run.
// Docs/decisions/0086: every lease time is the database's clock (`now()`), so two hosts whose clocks differ agree on
// whether a lease holds. Tests may pass a time instead.
import { randomBytes } from 'node:crypto';
import { type Db, type SQL, and, eq, inArray, isNull, laneLeases, lte, ne, or, runs, sql } from '@factory/db';
import type { Logger } from './logger';

export const LEASE_RENEW_MS = 10_000;
export const LEASE_MS = 45_000;

/** This process's id as a lease owner. */
export const newLeaseOwner = () => `${process.pid}-${randomBytes(6).toString('hex')}`;

/** The time leases are read against: the database's now, or the time a test gives. */
const at = (now?: Date): SQL => (now ? sql`${now}::timestamptz` : sql`now()`);
/** A lease taken or renewed at `now` holds until this. */
const until = (now?: Date): SQL => sql`(${at(now)} + ${`${LEASE_MS} milliseconds`}::interval)`;

/** Only run rows have leases; other work in the registry (a task's checks) has an id that is not a run's. */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A run counts as live while its lease holds. A run started moments ago may not have its first lease yet: within one
 * lease period of its start it counts as live too.
 */
export function liveLease(now?: Date): SQL {
  return sql`(${runs.leaseUntil} > ${at(now)} or (${runs.leaseUntil} is null and ${runs.startedAt} > ${at(now)} - ${`${LEASE_MS} milliseconds`}::interval))`;
}

/** Whether a run of the work item is live in any process. */
export async function hasLiveRun(db: Db, workItemId: string, now?: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.workItemId, workItemId), eq(runs.status, 'running'), liveLease(now)))
    .limit(1);
  return !!row;
}

/** Marks the running runs of a work item or task for killing; the process that holds each aborts it. */
export async function requestKill(
  db: Db,
  filter: { workItemId?: string; taskId?: string; before?: string },
): Promise<number> {
  const match = [
    ...(filter.workItemId ? [eq(runs.workItemId, filter.workItemId)] : []),
    ...(filter.taskId ? [eq(runs.taskId, filter.taskId)] : []),
  ];
  if (!match.length) return 0;
  const marked = await db
    .update(runs)
    .set({ killRequestedAt: sql`now()` })
    .where(
      and(
        eq(runs.status, 'running'),
        isNull(runs.killRequestedAt),
        or(...match),
        filter.before ? lte(runs.startedAt, new Date(filter.before)) : undefined,
      ),
    )
    .returning({ id: runs.id });
  return marked.length;
}

/**
 * Takes a free slot of `lane` (one of `slots`) for `owner`, or one whose holder's lease lapsed. Null when every slot is
 * held. One statement per slot, so two processes can never take the same one.
 */
export async function tryLane(
  db: Db,
  lane: string,
  slots: number,
  owner: string,
  now?: Date,
): Promise<number | null> {
  for (let slot = 0; slot < slots; slot++) {
    const r = await db.execute<{ slot: number }>(sql`
      insert into lane_leases (lane, slot, owner, lease_until) values (${lane}, ${slot}, ${owner}, ${until(now)})
      on conflict (lane, slot) do update set owner = excluded.owner, lease_until = excluded.lease_until
        where lane_leases.lease_until < ${at(now)}
      returning slot`);
    if (r.rows.length) return slot;
  }
  return null;
}

/** Gives a lane slot back. */
export async function releaseLane(db: Db, lane: string, slot: number, owner: string): Promise<void> {
  await db
    .delete(laneLeases)
    .where(and(eq(laneLeases.lane, lane), eq(laneLeases.slot, slot), eq(laneLeases.owner, owner)));
}

/** A lane slot a job of this process holds. */
export type HeldSlot = { lane: string; slot: number };

/** The part of the run registry (and the lanes) the lease loop needs. */
export type LeaseHolder = {
  liveIds(): string[];
  abort(runId: string): boolean;
  /** The lane slots this process's jobs hold now. A slot not listed (its release failed) lapses by itself. */
  heldSlots?(): HeldSlot[];
};

/**
 * Renews the leases of this process's runs and of the lane slots its jobs hold, then aborts the runs a kill request
 * marked, and the runs another process found dead and failed (docs/decisions/0086), so no run goes on that the
 * factory has given up on. Returns how many it aborted.
 */
export async function renewLeases(db: Db, owner: string, holder: LeaseHolder, now?: Date): Promise<number> {
  const slots = holder.heldSlots?.() ?? [];
  if (slots.length)
    await db
      .update(laneLeases)
      .set({ leaseUntil: until(now) })
      .where(
        and(
          eq(laneLeases.owner, owner),
          or(...slots.map((s) => and(eq(laneLeases.lane, s.lane), eq(laneLeases.slot, s.slot)))),
        ),
      );
  const ids = holder.liveIds().filter((id) => RUN_ID.test(id));
  if (!ids.length) return 0;
  await db
    .update(runs)
    .set({ leaseOwner: owner, leaseUntil: until(now) })
    .where(and(inArray(runs.id, ids), eq(runs.status, 'running')));
  const marked = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(inArray(runs.id, ids), or(sql`${runs.killRequestedAt} is not null`, ne(runs.status, 'running'))),
    );
  let n = 0;
  for (const r of marked) if (holder.abort(r.id)) n++;
  return n;
}

/** On a clean stop: this process's leases end now, so another process recovers its work at once. */
export async function releaseOwner(db: Db, owner: string): Promise<void> {
  await db
    .update(runs)
    .set({ leaseUntil: sql`now()` })
    .where(and(eq(runs.leaseOwner, owner), eq(runs.status, 'running')));
  await db.delete(laneLeases).where(eq(laneLeases.owner, owner));
}

/** Starts the lease loop; returns its stop function. `also` runs after each renewal (the dead-run sweep). */
export function startLeaseLoop(
  db: Db,
  owner: string,
  holder: LeaseHolder,
  logger: Logger,
  also?: () => Promise<unknown>,
): () => void {
  let busy = false;
  const beat = async () => {
    if (busy) return;
    busy = true;
    try {
      const killed = await renewLeases(db, owner, holder);
      if (killed) logger.info({ killed }, 'runs killed on request');
    } catch (err) {
      logger.warn({ err }, 'could not renew run leases');
    }
    try {
      await also?.();
    } catch (err) {
      logger.warn({ err }, 'dead-run sweep failed');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void beat(), LEASE_RENEW_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
