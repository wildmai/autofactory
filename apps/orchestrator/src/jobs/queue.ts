import type { SqlExecutor } from '@factory/db';
import { PgBoss } from 'pg-boss';
import { LANED } from './lanes';

/** Section 3: pg-boss queues. One exclusive queue per job kind, so a duplicate singleton key is a no-op. */
export const QUEUES = [
  'intake',
  'judge',
  'supervisor',
  'analyst',
  'harness',
  'checks',
  'act',
  'integrate',
  'checker',
  'verify',
  'reconcile',
  'tick',
  'kill',
  'schedules',
  'maintenance',
  'role-test',
  'notify',
  'learn',
  'channel',
  'interact',
  'pr-refresh',
  'tidy',
  'memory',
] as const;
export type QueueName = (typeof QUEUES)[number];

export type SendOptions = {
  singletonKey: string;
  projectId?: string;
  startAfter?: Date | number;
  tx?: { exec: SqlExecutor };
};
/**
 * Docs/decisions/0085: a job's lease. pg-boss renews it while the handler runs and fails the job once it lapses.
 * Docs/decisions/0086: a minute, so a database that stalls for half a minute does not fail live jobs (which a retry
 * would then run twice); pg-boss does not stop the handler of a job it failed.
 */
export const JOB_HEARTBEAT_SECONDS = 60;
/**
 * A job whose claim this process lost while its handler still ran: pg-boss failed or retried it (its heartbeat was
 * late, or it ran past its expiry), so another attempt may run beside this one. Not reported while the queue stops.
 */
export type LostJob = { queue: QueueName; id: string; reason: string; ranMs: number };

/**
 * Queues whose job may be lost without anyone needing to hear of it: `tick` is idempotent and sent again every few
 * seconds, so a lost tick is only a slow one.
 */
const QUIET_WHEN_LOST: ReadonlySet<QueueName> = new Set(['tick']);

/**
 * Docs/decisions/0087: lost jobs for the log. Each queue says so at most once a minute (with how many more it lost
 * meanwhile), as a warning (debug for `tick`), with pg-boss's reason and how long the handler had run. A queue pg-boss
 * retries says that the job may run twice.
 */
export function lostJobLogger(
  log: { warn: (o: object, msg: string) => void; debug: (o: object, msg: string) => void },
  everyMs = 60_000,
  now: () => number = Date.now,
): (job: LostJob) => void {
  const last = new Map<string, { at: number; more: number }>();
  return (job) => {
    const seen = last.get(job.queue);
    if (seen && now() - seen.at < everyMs) {
      seen.more++;
      return;
    }
    last.set(job.queue, { at: now(), more: 0 });
    const o = {
      queue: job.queue,
      job: job.id,
      reason: job.reason,
      ran_s: Math.round(job.ranMs / 1000),
      ...(seen?.more ? { more_since_last: seen.more } : {}),
    };
    if (QUIET_WHEN_LOST.has(job.queue)) log.debug(o, 'job claim lost while it ran');
    else
      log.warn(
        o,
        NO_RETRY.has(job.queue)
          ? 'job claim lost while it ran; its handler carries on'
          : 'job claim lost while it ran; pg-boss may run it again beside this one',
      );
  };
}

export type JobHandler<T> = (data: T, job: { id: string; retryCount: number }) => Promise<void>;
/** A job waiting or running: what the resume pass reads to tell a stalled item from a busy one (0033). */
export type QueuedJob = {
  id: string;
  queue: string;
  data: Record<string, unknown>;
  state: 'created' | 'retry' | 'active';
  startedOn: Date | null;
  /** Docs/decisions/0085: an active job whose heartbeat is fresh, in whichever process runs it. */
  alive: boolean;
};

export interface JobQueue {
  send<T extends object>(queue: QueueName, data: T, opts: SendOptions): Promise<void>;
  work<T>(queue: QueueName, opts: { concurrency: number }, handler: JobHandler<T>): Promise<void>;
  /** Jobs not finished yet (created, retry or active). */
  queued(): Promise<QueuedJob[]>;
  /** The data of the newest job on `queue` whose data contains `match`, finished or not. */
  latest(queue: QueueName, match: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  /** Fails jobs left active by an earlier process, so their singleton keys can be sent again (0033). */
  failAbandoned(jobs: QueuedJob[], error: string): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Long-running queues are not retried by pg-boss: the engine decides retries (Act rules R2/R3). */
const NO_RETRY: ReadonlySet<QueueName> = new Set([
  'pr-refresh',
  'harness',
  'supervisor',
  'analyst',
  'checks',
  'integrate',
  'checker',
  'role-test',
  'learn',
]);

export class PgBossQueue implements JobQueue {
  private readonly boss: PgBoss;

  constructor(
    connectionString: string,
    private readonly opts: {
      pollingIntervalSeconds?: number;
      onError?: (err: Error) => void;
      /** Docs/decisions/0087: a job's claim was lost while its handler ran. */
      onLost?: (job: LostJob) => void;
      /** How often a running job's heartbeat is renewed; half the heartbeat by default (tests shorten it). */
      heartbeatRefreshSeconds?: number;
    } = {},
  ) {
    this.boss = new PgBoss({ connectionString, schema: 'pgboss', max: 4 });
    this.boss.on('error', (err: Error) => this.opts.onError?.(err));
  }

  async start(): Promise<void> {
    await this.boss.start();
    for (const name of QUEUES) {
      const options = {
        retryLimit: NO_RETRY.has(name) ? 0 : 3,
        retryDelay: 5,
        retryBackoff: true,
        // Act includes bounded supervisor runs and a probe. Its per-cycle lane excludes overlapping retries.
        expireInSeconds: NO_RETRY.has(name) || name === 'act' ? 4 * 3600 : 15 * 60,
        heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
      };
      await this.boss.createQueue(name, { policy: 'exclusive', ...options });
      // A queue made by an earlier version keeps its options until they are updated (docs/decisions/0085).
      await this.boss.updateQueue(name, options);
    }
  }

  /** Set once stop begins: pg-boss aborts the handlers still running then, which is not a lost job. */
  private stopping = false;

  async stop(): Promise<void> {
    this.stopping = true;
    await this.boss.stop({ graceful: true, timeout: 5_000 });
  }

  async send<T extends object>(queue: QueueName, data: T, opts: SendOptions): Promise<void> {
    await this.boss.send(queue, data, {
      singletonKey: opts.singletonKey,
      ...(opts.projectId ? { group: { id: opts.projectId } } : {}),
      ...(opts.startAfter !== undefined
        ? { startAfter: opts.startAfter instanceof Date ? opts.startAfter : opts.startAfter }
        : {}),
      ...(opts.tx ? { db: opts.tx.exec } : {}),
    });
  }

  async queued(): Promise<QueuedJob[]> {
    const r = await this.boss.getDb().executeSql(
      `select id::text as id, name, data, state::text as state, started_on,
          state = 'active' and heartbeat_seconds is not null
            and coalesce(heartbeat_on, started_on) > now() - heartbeat_seconds * 2 * interval '1 second' as alive
        from pgboss.job where state in ('created', 'retry', 'active')`,
    );
    return (
      r.rows as Array<{
        id: string;
        name: string;
        data: unknown;
        state: QueuedJob['state'];
        started_on: Date | null;
        alive: boolean;
      }>
    ).map((j) => ({
      id: j.id,
      queue: j.name,
      data: (j.data ?? {}) as Record<string, unknown>,
      state: j.state,
      startedOn: j.started_on,
      alive: j.alive,
    }));
  }

  async latest(queue: QueueName, match: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const r = await this.boss
      .getDb()
      .executeSql(
        'select data from pgboss.job where name = $1 and data @> $2::jsonb order by created_on desc limit 1',
        [queue, JSON.stringify(match)],
      );
    return ((r.rows[0] as { data?: Record<string, unknown> } | undefined)?.data ?? null) as Record<
      string,
      unknown
    > | null;
  }

  async failAbandoned(jobs: QueuedJob[], error: string): Promise<void> {
    for (const j of jobs) await this.boss.fail(j.queue, j.id, { error });
  }

  async work<T>(queue: QueueName, opts: { concurrency: number }, handler: JobHandler<T>): Promise<void> {
    // Skip saturated projects before claiming jobs. Lanes still protect shared worktrees and older jobs.
    const lane = queue === 'pr-refresh' || queue === 'tidy' ? 'integrate' : queue;
    const capacity = lane in LANED ? LANED[lane as keyof typeof LANED].perProject : undefined;
    await this.boss.work<T>(
      queue,
      {
        batchSize: 1,
        localConcurrency: opts.concurrency,
        ...(capacity ? { groupConcurrency: capacity } : {}),
        pollingIntervalSeconds: this.opts.pollingIntervalSeconds ?? 2,
        ...(this.opts.heartbeatRefreshSeconds
          ? { heartbeatRefreshSeconds: this.opts.heartbeatRefreshSeconds }
          : {}),
      },
      async (jobs) => {
        for (const job of jobs) {
          // Docs/decisions/0087: pg-boss aborts a job's signal when this worker no longer holds its claim (failed or
          // retried after a late heartbeat, or past its expiry) and when the worker stops. Only the first is news.
          const signal = (job as { signal?: AbortSignal }).signal;
          const started = Date.now();
          const lost = () => {
            if (this.stopping) return;
            const r = signal?.reason as { message?: string } | string | undefined;
            this.opts.onLost?.({
              queue,
              id: job.id,
              reason: (typeof r === 'string' ? r : r?.message) || 'aborted',
              ranMs: Date.now() - started,
            });
          };
          signal?.addEventListener('abort', lost, { once: true });
          try {
            await handler(job.data, { id: job.id, retryCount: job.retryCount });
          } finally {
            signal?.removeEventListener('abort', lost);
          }
        }
      },
    );
  }
}
