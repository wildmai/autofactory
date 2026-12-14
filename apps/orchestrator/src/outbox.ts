import { createHash } from 'node:crypto';
import {
  type Db,
  type DbOrTx,
  and,
  appendEvent,
  asc,
  eq,
  inArray,
  newId,
  outbox,
  sql,
  trackerLinks,
} from '@factory/db';
import {
  type ApplyResult,
  type LinkRef,
  type OutboxOp,
  type Provider,
  type TrackerClient,
  TrackerHttpError,
} from '@factory/trackers';
import { mapConcurrent } from './concurrent';
import { type HeldSlot, newLeaseOwner, tryLane } from './leases';
import type { Logger } from './logger';

export type OutboxLink = { entityType: string; entityId: string };
export type OutboxPayload = { op: OutboxOp; link?: OutboxLink };

export const MAX_ATTEMPTS = 8;
/**
 * Docs/decisions/0059: a write that fails on the network, a server error, a timeout or a rate limit is an outage, not
 * a bad request. It keeps its place and is retried every 10 minutes for about a day (7 backoff steps, then 10-minute
 * waits) instead of dying after four minutes; refused requests (other 4xx) still die after MAX_ATTEMPTS.
 */
export const OUTAGE_ATTEMPTS = 150;

export function isOutage(err: unknown): boolean {
  if (!(err instanceof TrackerHttpError)) return true;
  const s = err.status;
  return s === null || s >= 500 || s === 408 || s === 429;
}

/**
 * Gives dead writes another round: from the console's Retry, or when the binding verifies again (a new token, say).
 * Returns how many came back.
 */
export async function reviveOutbox(
  db: Db,
  where: { projectId: string; provider?: Provider; id?: string },
): Promise<number> {
  const rows = await db
    .update(outbox)
    .set({ status: 'failed', attempts: 0, nextAttemptAt: new Date() })
    .where(
      and(
        eq(outbox.projectId, where.projectId),
        eq(outbox.status, 'dead'),
        ...(where.provider ? [eq(outbox.provider, where.provider)] : []),
        ...(where.id ? [eq(outbox.id, where.id)] : []),
      ),
    )
    .returning({ id: outbox.id });
  if (rows.length)
    await appendEvent(db, {
      projectId: where.projectId,
      type: 'watchdog.healed',
      data: { probe: 'outbox', revived: rows.length, ...(where.id ? { outbox_id: where.id } : {}) },
    });
  return rows.length;
}

/** Resolve a dead write atomically with the user's decision and its attention event. */
export async function dismissOutbox(db: Db, id: string, action: 'skip' | 'delete') {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(outbox).where(eq(outbox.id, id)).for('update');
    if (!row) return 'not_found' as const;
    if (row.status !== 'dead') return 'conflict' as const;
    if (action === 'skip') await tx.update(outbox).set({ status: 'skipped' }).where(eq(outbox.id, id));
    else await tx.delete(outbox).where(eq(outbox.id, id));
    await appendEvent(tx, {
      projectId: row.projectId,
      type: action === 'skip' ? 'outbox.skipped' : 'outbox.deleted',
      data: { outbox_id: id, op: row.op, provider: row.provider },
    });
    await appendEvent(tx, {
      projectId: row.projectId,
      type: 'attention.changed',
      data: { open: false, outbox_id: id, action },
    });
    return action === 'skip' ? ('skipped' as const) : ('deleted' as const);
  });
}
const OPS_WITH_EXISTING = new Set(['comment.upsert', 'issue.create', 'milestone.upsert', 'pr.upsert']);

export const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
/** Placeholder for a string field; the sender replaces it once the entity exists. */
export const linkText = (entityType: string, entityId: string, field: LinkRef['field'] = 'url'): string =>
  `{{link:${entityType}:${entityId}:${field}}}`;
export const linkRef = (
  entityType: string,
  entityId: string,
  field: LinkRef['field'] = 'external_id',
): LinkRef => ({ $link: { entityType, entityId }, field });

/** Every tracker write is an outbox row with an idempotency key (section 7.4); duplicates are dropped. */
export async function enqueueOutbox(
  db: DbOrTx,
  row: { projectId: string; provider: Provider; op: OutboxOp; idempotencyKey: string; link?: OutboxLink },
): Promise<void> {
  const payload: OutboxPayload = row.link ? { op: row.op, link: row.link } : { op: row.op };
  await db
    .insert(outbox)
    .values({
      id: newId(),
      projectId: row.projectId,
      provider: row.provider,
      op: row.op.op,
      payload,
      idempotencyKey: row.idempotencyKey,
    })
    .onConflictDoNothing()
    .returning({ wake: sql`pg_notify('factory_outbox','')` });
}

export type TrackerResolver = (projectId: string, provider: Provider) => Promise<TrackerClient | null>;

class Unresolved extends Error {}

async function resolveRefs(db: Db, projectId: string, provider: Provider, op: OutboxOp): Promise<OutboxOp> {
  const resolveOne = async (v: unknown): Promise<unknown> => {
    if (!v || typeof v !== 'object' || !('$link' in v)) return v;
    const ref = v as LinkRef;
    // Same provider first; a PR on GitHub or a Linear sub-issue may be referenced from the other tracker.
    const rows = await db
      .select()
      .from(trackerLinks)
      .where(
        and(
          eq(trackerLinks.projectId, projectId),
          eq(trackerLinks.entityType, ref.$link.entityType),
          eq(trackerLinks.entityId, ref.$link.entityId),
        ),
      );
    const l = rows.find((r) => r.provider === provider) ?? rows[0];
    if (!l) throw new Unresolved(`${ref.$link.entityType}:${ref.$link.entityId} not yet created`);
    const field = ref.field ?? 'external_id';
    return field === 'external_number'
      ? (l.externalNumber ?? l.externalId)
      : field === 'url'
        ? (l.url ?? '')
        : l.externalId;
  };
  // String fields may embed {{link:<entityType>:<entityId>:<field>}}, e.g. a PR URL inside a comment body.
  const resolveText = async (v: unknown): Promise<unknown> => {
    if (typeof v !== 'string' || !v.includes('{{link:')) return resolveOne(v);
    let text = v;
    for (const m of v.matchAll(/\{\{link:([a-z_]+):([0-9a-f-]{36}):(external_id|external_number|url)\}\}/g)) {
      const value = await resolveOne(linkRef(m[1]!, m[2]!, m[3] as LinkRef['field']));
      text = text.replace(m[0], String(value));
    }
    return text;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op))
    out[k] = Array.isArray(v) ? await Promise.all(v.map(resolveOne)) : await resolveText(v);
  return out as OutboxOp;
}

/**
 * Continuous outbox sender. Strict FIFO per (project, provider), at most one write per second per
 * target, exponential backoff that honors Retry-After, and `dead` after 8 attempts.
 */
export class OutboxSender {
  private readonly held = new Set<string>();
  private readonly owner: string;
  idle = false;

  heldSlots(): HeldSlot[] {
    return [...this.held].map((lane) => ({ lane, slot: 0 }));
  }
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly trackers: TrackerResolver,
    private readonly logger: Logger,
    private readonly opts: {
      owner?: string;
      minIntervalMs?: number;
      now?: () => number;
      /** Called after a row is sent (outside its transaction), e.g. to ingest an issue the factory opened. */
      onSent?: (
        row: { projectId: string; provider: Provider; idempotencyKey: string },
        payload: OutboxPayload,
        result: ApplyResult,
      ) => Promise<void>;
    } = {},
  ) {
    this.owner = opts.owner ?? newLeaseOwner();
  }

  /** One pass: sends at most one due row per target. Returns how many rows it sent. */
  async pass(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const now = this.opts.now?.() ?? Date.now();
      const heads = await this.db.execute<{ project_id: string; provider: Provider; due: boolean }>(sql`
        select distinct on (project_id, provider) project_id,provider,next_attempt_at <= ${new Date(now)} as due from outbox
        where status in ('pending', 'failed')
        order by project_id, provider, created_at, id`);
      this.idle = !heads.rows.length;
      const due = heads.rows.filter((h) => h.due);
      const sent = await mapConcurrent(due, 4, (h) => this.sendHead(h.project_id, h.provider));
      return sent.filter(Boolean).length;
    } finally {
      this.running = false;
    }
  }

  private async sendHead(projectId: string, provider: Provider): Promise<boolean> {
    // Hold the target across network I/O without tying up a database connection.
    const lane = `outbox:${projectId}:${provider}`;
    const at = this.opts.now ? new Date(this.opts.now()) : undefined;
    if ((await tryLane(this.db, lane, 1, this.owner, at)) === null) return false;
    this.held.add(lane);
    const now = at?.getTime() ?? Date.now();
    try {
      // Another worker may have advanced this target since the initial scan.
      const [row] = await this.db
        .select()
        .from(outbox)
        .where(
          and(
            eq(outbox.projectId, projectId),
            eq(outbox.provider, provider),
            sql`status in ('pending','failed')`,
          ),
        )
        .orderBy(asc(outbox.createdAt), asc(outbox.id))
        .limit(1);
      if (!row || row.nextAttemptAt.getTime() > now) return false;
      return await this.sendOne(row, now);
    } finally {
      this.held.delete(lane);
      // Keep the rate limit across workers, even when the write took less than one interval.
      const remaining = Math.max(
        0,
        (this.opts.minIntervalMs ?? 1000) - ((this.opts.now?.() ?? Date.now()) - now),
      );
      const until = at
        ? sql`${new Date(this.opts.now!() + remaining)}::timestamptz`
        : sql`now()+${remaining} * interval '1 millisecond'`;
      await this.db.execute(sql`update lane_leases set owner='',lease_until=${until}
        where lane=${lane} and slot=0 and owner=${this.owner}`);
    }
  }

  private async sendOne(row: typeof outbox.$inferSelect, now: number): Promise<boolean> {
    const payload = row.payload as OutboxPayload;
    const log = this.logger.child({ project: row.projectId, outbox: row.id, op: row.op });
    try {
      const client = await this.trackers(row.projectId, row.provider);
      if (!client) throw new Unresolved(`no ${row.provider} binding`);
      let op = await resolveRefs(this.db, row.projectId, row.provider, payload.op);
      if (payload.link && OPS_WITH_EXISTING.has(op.op)) {
        const [l] = await this.db
          .select()
          .from(trackerLinks)
          .where(
            and(
              eq(trackerLinks.provider, row.provider),
              eq(trackerLinks.entityType, payload.link.entityType),
              eq(trackerLinks.entityId, payload.link.entityId),
            ),
          );
        if (l) op = { ...op, existing: l.externalId } as OutboxOp;
      }
      const result = await client.apply(op);
      await this.db.transaction(async (tx) => {
        await tx
          .update(outbox)
          .set({ status: 'sent', attempts: row.attempts + 1, lastError: null })
          .where(eq(outbox.id, row.id));
        if (payload.link && result.externalId) {
          const values = {
            externalId: result.externalId,
            externalNumber: result.number ?? null,
            url: result.url ?? null,
            lastSyncedHash: hash(JSON.stringify(op)),
            lastSyncedAt: new Date(),
          };
          await tx
            .insert(trackerLinks)
            .values({
              id: newId(),
              projectId: row.projectId,
              provider: row.provider,
              entityType: payload.link.entityType,
              entityId: payload.link.entityId,
              ...values,
            })
            .onConflictDoUpdate({
              target: [trackerLinks.provider, trackerLinks.entityType, trackerLinks.entityId],
              set: {
                ...values,
                url: result.url ?? sql`${trackerLinks.url}`,
                externalNumber: result.number ?? sql`${trackerLinks.externalNumber}`,
              },
            });
        }
      });
      log.debug({ result }, 'outbox sent');
      // With links resolved: what the tracker now shows (a comment's PR link, say), not the placeholders.
      await this.opts
        .onSent?.(row, { ...payload, op }, result)
        .catch((err) => log.warn({ err }, 'outbox onSent failed'));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof Unresolved) {
        // A dependency is not created yet: wait without spending an attempt.
        await this.db
          .update(outbox)
          .set({ nextAttemptAt: new Date(now + 2_000), lastError: message })
          .where(eq(outbox.id, row.id));
        return false;
      }
      const attempts = row.attempts + 1;
      const retryAfter =
        err instanceof TrackerHttpError && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 0;
      const backoff = Math.max(retryAfter, Math.min(2 ** attempts * 1000, 10 * 60_000));
      const outage = isOutage(err);
      const dead = attempts >= (outage ? OUTAGE_ATTEMPTS : MAX_ATTEMPTS);
      await this.db
        .update(outbox)
        .set({
          status: dead ? 'dead' : 'failed',
          attempts,
          lastError: message.slice(0, 2000),
          nextAttemptAt: new Date(now + backoff),
        })
        .where(eq(outbox.id, row.id));
      log.warn({ err: message, attempts, dead, outage }, 'outbox send failed');
      // A long outage is worth a person's attention once, while the factory keeps trying.
      if (outage && attempts === MAX_ATTEMPTS)
        await appendEvent(this.db, {
          projectId: row.projectId,
          type: 'attention.changed',
          data: {
            open: true,
            reason: `Tracker write ${row.op} has failed ${attempts} times (${message.slice(0, 160)}); the factory keeps retrying every 10 minutes for a day.`,
            outbox_id: row.id,
          },
        });
      if (dead) {
        await appendEvent(this.db, {
          projectId: row.projectId,
          type: 'outbox.failed',
          data: { outbox_id: row.id, op: row.op, error: message.slice(0, 500) },
        });
        await appendEvent(this.db, {
          projectId: row.projectId,
          type: 'attention.changed',
          data: {
            open: true,
            reason: `Tracker write ${row.op} failed ${attempts} times: ${message.slice(0, 200)}`,
            outbox_id: row.id,
          },
        });
      }
      return false;
    }
  }

  async pending(projectId?: string): Promise<number> {
    const rows = await this.db
      .select({ id: outbox.id })
      .from(outbox)
      .where(
        projectId
          ? and(eq(outbox.projectId, projectId), inArray(outbox.status, ['pending', 'failed']))
          : inArray(outbox.status, ['pending', 'failed']),
      )
      .orderBy(asc(outbox.createdAt));
    return rows.length;
  }
}
