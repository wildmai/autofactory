// Test harness: the whole orchestrator in-process against the test database, the fake harness and a fake tracker.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_DATABASE_URL, resetTestDb } from '@factory/db/testing';
import { FAKE_HARNESS_DIR } from '@factory/fake-harness';
import { FakeTracker } from '@factory/trackers';
import { pino } from 'pino';
import { type App, type AppOverrides, createApp } from './app';
import { loadEnv } from './env';
import { createSkeletonJudgments, skeletonSupervisor } from './strategies/skeleton';

export const ADMIN_TOKEN = 'test-admin-token';
const REPO_ROOT = join(import.meta.dirname, '../../..');

export type TestApp = App & {
  tracker: FakeTracker;
  home: string;
  request: (method: string, url: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
};

export async function createTestApp(
  o: AppOverrides & {
    tracker?: FakeTracker;
    home?: string;
    reset?: boolean;
    port?: number;
    env?: Record<string, string>;
  } = {},
): Promise<TestApp> {
  if (o.reset !== false) await (await resetTestDb()).close();
  const home = o.home ?? mkdtempSync(join(tmpdir(), 'factory-home-'));
  const env = loadEnv({
    DATABASE_URL: TEST_DATABASE_URL,
    FACTORY_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
    FACTORY_ADMIN_TOKEN: ADMIN_TOKEN,
    FACTORY_HOME: home,
    FACTORY_BIND: `127.0.0.1:${o.port ?? 0}`,
    FACTORY_FAKE_HARNESS: FAKE_HARNESS_DIR,
    LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    ...o.env,
  });
  const tracker = o.tracker ?? new FakeTracker();
  tracker.writers.add('alice');
  const app = await createApp(env, {
    logger: pino({ level: env.LOG_LEVEL }),
    configDir: join(REPO_ROOT, 'config'),
    trackerFactory: async () => tracker,
    queuePollSeconds: 0.5,
    loops: { outboxMs: 100, outboxIntervalMs: 100, tickMs: 500, reconcileMs: 60_000 },
    ...o,
  });
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.server!.inject({
      method: method as 'GET',
      url,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };
  return Object.assign(app, { tracker, home, request });
}

export type { Supervisor } from './context';
export { skeletonSupervisor } from './strategies/skeleton';
export { releaseRetiredEscalations } from './retired';

/** Polls until `fn` returns a truthy value. */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; what?: string } = {},
): Promise<T> {
  const end = Date.now() + (opts.timeoutMs ?? 60_000);
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${opts.what ?? 'condition'}${last ? `: ${String(last)}` : ''}`);
}

/** Overrides for tests that do not exercise judgments or supervisor runs (the M1 skeleton strategies). */
export const skeleton: Pick<AppOverrides, 'judgments' | 'supervisor'> = {
  judgments: (ctx) => createSkeletonJudgments(ctx.db),
  supervisor: () => skeletonSupervisor,
};
