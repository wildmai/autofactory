import type { SqlExecutor } from '@factory/db';
import { PgBoss } from 'pg-boss';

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
] as const;
export type QueueName = (typeof QUEUES)[number];

export type SendOptions = {
  singletonKey: string;
  startAfter?: Date | number;
  tx?: { exec: SqlExecutor };
};
/**
 * Docs/decisions/0085: a job's lease. pg-boss renews it while the handler runs and fails the job once it lapses.
 * Docs/decisions/0086: a minute, so a database that stalls for half a minute does not fail live jobs (which a retry
 * would then run twice); pg-boss does not stop the handler of a job it failed.
 */
export const JOB_HEARTBEAT_SECONDS = 60;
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
    private readonly opts: { pollingIntervalSeconds?: number; onError?: (err: Error) => void } = {},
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
        expireInSeconds: NO_RETRY.has(name) ? 4 * 3600 : 15 * 60,
        heartbeatSeconds: JOB_HEARTBEAT_SECONDS,
      };
      await this.boss.createQueue(name, { policy: 'exclusive', ...options });
      // A queue made by an earlier version keeps its options until they are updated (docs/decisions/0085).
      await this.boss.updateQueue(name, options);
    }
  }

  async stop(): Promise<void> {
    await this.boss.stop({ graceful: true, timeout: 5_000 });
  }

  async send<T extends object>(queue: QueueName, data: T, opts: SendOptions): Promise<void> {
    await this.boss.send(queue, data, {
      singletonKey: opts.singletonKey,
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
    await this.boss.work<T>(
      queue,
      {
        batchSize: 1,
        localConcurrency: opts.concurrency,
        pollingIntervalSeconds: this.opts.pollingIntervalSeconds ?? 2,
      },
      async (jobs) => {
        for (const job of jobs) {
          // pg-boss gave up on the job (its heartbeat was late): it may be sent again while this handler runs.
          (job as { signal?: AbortSignal }).signal?.addEventListener('abort', () =>
            this.opts.onError?.(new Error(`job ${queue}/${job.id} lost its heartbeat while it ran`)),
          );
          await handler(job.data, { id: job.id, retryCount: job.retryCount });
        }
      },
    );
  }
}
