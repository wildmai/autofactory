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
] as const;
export type QueueName = (typeof QUEUES)[number];

export type SendOptions = { singletonKey: string; startAfter?: Date | number; tx?: { exec: SqlExecutor } };
export type JobHandler<T> = (data: T, job: { id: string; retryCount: number }) => Promise<void>;

export interface JobQueue {
  send<T extends object>(queue: QueueName, data: T, opts: SendOptions): Promise<void>;
  work<T>(queue: QueueName, opts: { concurrency: number }, handler: JobHandler<T>): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Long-running queues are not retried by pg-boss: the engine decides retries (Act rules R2/R3). */
const NO_RETRY: ReadonlySet<QueueName> = new Set([
  'harness',
  'supervisor',
  'analyst',
  'checks',
  'integrate',
  'checker',
  'role-test',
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
      await this.boss.createQueue(name, {
        policy: 'exclusive',
        retryLimit: NO_RETRY.has(name) ? 0 : 3,
        retryDelay: 5,
        retryBackoff: true,
        expireInSeconds: NO_RETRY.has(name) ? 4 * 3600 : 15 * 60,
      });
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

  async work<T>(queue: QueueName, opts: { concurrency: number }, handler: JobHandler<T>): Promise<void> {
    await this.boss.work<T>(
      queue,
      {
        batchSize: 1,
        localConcurrency: opts.concurrency,
        pollingIntervalSeconds: this.opts.pollingIntervalSeconds ?? 2,
      },
      async (jobs) => {
        for (const job of jobs) await handler(job.data, { id: job.id, retryCount: job.retryCount });
      },
    );
  }
}
