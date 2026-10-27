import { join } from 'node:path';
import {
  type Database,
  SecretBox,
  SecretStore,
  and,
  bindings,
  createDb,
  eq,
  inArray,
  migrateUp,
  projects,
  runs,
  sql,
  tasks,
  workItems,
} from '@factory/db';
import { Engine } from '@factory/engine';
import { ClaudeCodeAdapter, CodexAdapter, type HarnessAdapter, type HarnessKind } from '@factory/harness';
import { type FactoryConfig, loadMcpServers, loadPlaybooks, loadSkills, seedRoles } from '@factory/registry';
import {
  GithubClient,
  LinearClient,
  type LinearRef,
  type TrackerClient,
  ghExec,
  linearTransport,
} from '@factory/trackers';
import { WorkspaceManager } from '@factory/workspace';
import type { FastifyInstance } from 'fastify';
import { handleTrackerComment } from './commands';
import {
  type AppContext,
  type BindingRow,
  type Judgments,
  type ProjectRow,
  RunRegistry,
  type Supervisor,
  configOf,
} from './context';
import { execVersion } from './doctor';
import { FactorySink } from './effects';
import type { Env } from './env';
import { buildServer } from './http/server';
import { checkerJob } from './jobs/checker';
import {
  analystJob,
  ingest,
  intakeJob,
  judgeJob,
  reconcileJob,
  supervisorJob,
  verifyJob,
} from './jobs/intake';
import { integrateJob, killJob, tickJob } from './jobs/pipeline';
import { type JobQueue, PgBossQueue } from './jobs/queue';
import { actJob, checksJob, harnessJob } from './jobs/work';
import { LogBuffer, type Logger, createLogger } from './logger';
import { type MaintenanceData, jevHealth, maintenanceJob } from './maintenance';
import { type NotifyData, notifyJob } from './notify';
import { OutboxSender } from './outbox';
import { schedulesJob, syncSchedules } from './schedules';
import { createJevJudgments, jevClientFor } from './strategies/jev';
import { roleTestJob } from './strategies/role-test';
import { createAgentSupervisor } from './strategies/supervisor';

export type Mode = 'all' | 'api' | 'worker';

export type AppOverrides = {
  logger?: Logger;
  /** Receives the records of the default logger; ignored when `logger` is given. */
  logs?: LogBuffer;
  configDir?: string;
  /** Drizzle migrations; the npm package ships its own copy (docs/decisions/0016). */
  migrationsFolder?: string;
  trackerFactory?: (binding: BindingRow) => Promise<TrackerClient>;
  judgments?: (ctx: AppContext) => Judgments;
  supervisor?: (ctx: AppContext) => Supervisor;
  harnesses?: Partial<Record<HarnessKind, HarnessAdapter>>;
  queuePollSeconds?: number;
  loops?: {
    outboxMs?: number;
    outboxIntervalMs?: number;
    tickMs?: number;
    reconcileMs?: number;
    schedulesMs?: number;
  };
  version?: string;
};

export type App = {
  ctx: AppContext;
  server: FastifyInstance | null;
  start(mode: Mode): Promise<void>;
  stop(): Promise<void>;
};

const OPEN_RUNNING = ['running'] as const;

export async function createApp(env: Env, o: AppOverrides = {}): Promise<App> {
  const logs = o.logs ?? new LogBuffer();
  const logger =
    o.logger ??
    createLogger(env.LOG_LEVEL, { format: env.FACTORY_LOG_FORMAT, file: env.FACTORY_LOG_FILE, buffer: logs });
  const database: Database = createDb(env.DATABASE_URL, { max: 10 });
  const queue: JobQueue = new PgBossQueue(env.DATABASE_URL, {
    pollingIntervalSeconds: o.queuePollSeconds ?? 1,
    onError: (err) => logger.error({ err }, 'job queue error'),
  });
  const secrets = new SecretStore(database.db, await SecretBox.fromBase64(env.FACTORY_SECRET_KEY));
  const configDir = o.configDir ?? env.FACTORY_CONFIG_DIR ?? join(process.cwd(), 'config');
  const fakeDir = env.FACTORY_FAKE_HARNESS;
  const adapterOpts = {
    factoryHome: env.FACTORY_HOME,
    resolveSecret: async (name: string) => (await secrets.get(name)) ?? '',
  };
  const harnesses: Record<HarnessKind, HarnessAdapter> = {
    claude_code:
      o.harnesses?.claude_code ??
      new ClaudeCodeAdapter({ ...adapterOpts, bin: fakeDir ? join(fakeDir, 'claude') : 'claude' }),
    codex:
      o.harnesses?.codex ??
      new CodexAdapter({ ...adapterOpts, bin: fakeDir ? join(fakeDir, 'codex') : 'codex' }),
  };
  const listeners = new Set<() => void>();
  const trackerCache = new Map<string, TrackerClient>();
  const workspaceCache = new Map<string, WorkspaceManager>();

  const forBinding = async (binding: BindingRow): Promise<TrackerClient> => {
    if (o.trackerFactory) {
      const cached = trackerCache.get(binding.id);
      if (cached) return cached;
      const client = await o.trackerFactory(binding);
      trackerCache.set(binding.id, client);
      return client;
    }
    // Keyed by the project's last settings change too, so a new trigger label or status mapping takes effect.
    const [p] = await database.db.select().from(projects).where(eq(projects.id, binding.projectId));
    const config = p ? configOf(p) : null;
    const key = `${binding.id}:${binding.secretId}:${p?.updatedAt.getTime() ?? 0}`;
    const cached = trackerCache.get(key);
    if (cached) return cached;
    const token = binding.secretId ? await secrets.getById(binding.secretId) : null;
    if (!token) throw new Error(`binding ${binding.id} has no token`);
    const webhookSecret = binding.webhookSecretId ? await secrets.getById(binding.webhookSecretId) : null;
    let client: TrackerClient;
    if (binding.provider === 'github') {
      client = new GithubClient({
        ref: binding.externalRef as { owner: string; repo: string; projectNumber?: number | null },
        gh: ghExec(token),
        webhookSecret,
        publicUrl: env.FACTORY_PUBLIC_URL ?? null,
        pollSeconds: env.FACTORY_POLL_SECONDS,
        triggerLabel: config?.triggers.label,
        waitForPing: (hookId, ms) => waitForEvent(database, 'webhook.ping', (d) => d.hook_id === hookId, ms),
      });
    } else {
      client = new LinearClient({
        ref: binding.externalRef as LinearRef,
        gql: linearTransport(token),
        webhookSecret,
        publicUrl: env.FACTORY_PUBLIC_URL ?? null,
        pollSeconds: env.FACTORY_POLL_SECONDS,
        triggerLabel: config?.triggers.label,
        statusMapping: config?.status_mapping.linear as Record<string, string> | undefined,
      });
    }
    for (const k of trackerCache.keys()) if (k.startsWith(`${binding.id}:`)) trackerCache.delete(k);
    trackerCache.set(key, client);
    return client;
  };

  const ctx: AppContext = {
    env,
    logger,
    logs,
    database,
    db: database.db,
    queue,
    engine: undefined as unknown as Engine,
    secrets,
    registry: {
      configDir,
      skills: loadSkills(configDir),
      mcp: loadMcpServers(configDir),
      playbooks: loadPlaybooks(configDir),
    },
    harnesses,
    harnessVersions: {},
    jevModels: new Map(),
    trackers: {
      forBinding,
      async forProject(projectId, provider) {
        const [b] = await database.db
          .select()
          .from(bindings)
          .where(and(eq(bindings.projectId, projectId), eq(bindings.provider, provider)));
        return b ? forBinding(b) : null;
      },
    },
    async workspace(project: ProjectRow) {
      const cached = workspaceCache.get(project.id);
      if (cached) return cached;
      const config = configOf(project);
      let remoteUrl = config.bindings.repo_url;
      if (!remoteUrl && config.bindings.github) {
        const [b] = await database.db
          .select()
          .from(bindings)
          .where(and(eq(bindings.projectId, project.id), eq(bindings.provider, 'github')));
        const token = b?.secretId ? await secrets.getById(b.secretId) : null;
        remoteUrl = `https://${token ? `x-access-token:${token}@` : ''}github.com/${config.bindings.github.owner}/${config.bindings.github.repo}.git`;
      }
      if (!remoteUrl) throw new Error(`project ${project.slug} has no repository`);
      const ws = new WorkspaceManager({
        factoryHome: env.FACTORY_HOME,
        projectSlug: project.slug,
        remoteUrl,
        defaultBranch: config.project.default_branch,
      });
      workspaceCache.set(project.id, ws);
      return ws;
    },
    judgments: undefined as unknown as Judgments,
    supervisor: undefined as unknown as Supervisor,
    runs: new RunRegistry(),
    containerRuntime: false,
    usageLimitedUntil: {},
    harnessAvailable(h: HarnessKind, config: FactoryConfig) {
      const v = ctx.harnessVersions[h];
      if (!v || config.harnesses[h].slots === 0) return false;
      const limited = ctx.usageLimitedUntil[h];
      if (limited && limited.getTime() > Date.now()) return false;
      const pinned = config.harnesses[h].pinned_version;
      return !pinned || pinned === v || config.harnesses.allow_unpinned;
    },
    handleComment: (workItemId, comment, tracker) => handleTrackerComment(ctx, workItemId, comment, tracker),
    notify() {
      for (const l of listeners) l();
    },
  };
  ctx.engine = new Engine(database.pool, new FactorySink(ctx), logger);
  // Section 10: Jev when a key (or the fake) is configured; with no client, judgments fall back to the supervisor.
  ctx.judgments = o.judgments
    ? o.judgments(ctx)
    : createJevJudgments(ctx, { client: (project) => jevClientFor(ctx, project) });
  ctx.supervisor = o.supervisor ? o.supervisor(ctx) : createAgentSupervisor(ctx);

  let server: FastifyInstance | null = null;
  const timers: NodeJS.Timeout[] = [];
  let started: Mode | null = null;

  async function startWorkers(): Promise<void> {
    const wrap =
      <T>(name: string, fn: (data: T) => Promise<void>) =>
      async (data: T) => {
        try {
          await fn(data);
        } catch (err) {
          logger.error({ err, job: name, data }, 'job failed');
          throw err;
        }
      };
    const claudeSlots = 4;
    await queue.work(
      'intake',
      { concurrency: 2 },
      wrap('intake', (d: { inboundEventId: string }) => intakeJob(ctx, d)),
    );
    await queue.work(
      'judge',
      { concurrency: 2 },
      wrap('judge', (d: { workItemId: string; checkpoint: string }) => judgeJob(ctx, d)),
    );
    await queue.work(
      'supervisor',
      { concurrency: 2 },
      wrap('supervisor', (d: Parameters<typeof supervisorJob>[1]) => supervisorJob(ctx, d)),
    );
    await queue.work(
      'analyst',
      { concurrency: 1 },
      wrap('analyst', (d: { workItemId: string }) => analystJob(ctx, d)),
    );
    await queue.work(
      'harness',
      { concurrency: claudeSlots * 2 },
      wrap('harness', (d: { taskId: string; cycle: number }) => harnessJob(ctx, d)),
    );
    await queue.work(
      'checks',
      { concurrency: 2 },
      wrap('checks', (d: { taskId: string; cycle: number }) => checksJob(ctx, d)),
    );
    await queue.work(
      'act',
      { concurrency: 2 },
      wrap('act', (d: { taskId: string; cycle: number }) => actJob(ctx, d)),
    );
    await queue.work(
      'integrate',
      { concurrency: 1 },
      wrap('integrate', (d: { workItemId: string }) => integrateJob(ctx, d)),
    );
    await queue.work(
      'checker',
      { concurrency: 1 },
      wrap('checker', (d: { workItemId: string }) => checkerJob(ctx, d)),
    );
    await queue.work(
      'verify',
      { concurrency: 1 },
      wrap('verify', (d: { bindingId: string }) => verifyJob(ctx, d)),
    );
    await queue.work(
      'reconcile',
      { concurrency: 1 },
      wrap('reconcile', (d: { bindingId: string }) => reconcileJob(ctx, d)),
    );
    await queue.work(
      'tick',
      { concurrency: 1 },
      wrap('tick', () => tickJob(ctx)),
    );
    await queue.work(
      'notify',
      { concurrency: 2 },
      wrap('notify', async (d: NotifyData) => {
        await notifyJob(ctx, d);
      }),
    );
    await queue.work(
      'maintenance',
      { concurrency: 1 },
      wrap('maintenance', (d: MaintenanceData) => maintenanceJob(ctx, d)),
    );
    await queue.work(
      'role-test',
      { concurrency: 1 },
      wrap('role-test', (d: Parameters<typeof roleTestJob>[1]) => roleTestJob(ctx, d)),
    );
    await queue.work(
      'kill',
      { concurrency: 1 },
      wrap('kill', (d: { workItemId?: string; taskId?: string }) => killJob(ctx, d)),
    );

    const sender = new OutboxSender(database.db, ctx.trackers.forProject, logger, {
      minIntervalMs: o.loops?.outboxIntervalMs,
      // A scheduled job's issue becomes a work item right away instead of at the next reconcile.
      onSent: async (row, payload, result) => {
        // Docs/decisions/0024: the factory merged the PR itself, so the item is done.
        if (payload.op.op === 'pr.merge' && payload.link?.entityType === 'work_item') {
          await ctx.engine.workItem(payload.link.entityId, { type: 'pr.merged', hasWriteAccess: true });
          ctx.notify();
          return;
        }
        if (payload.link?.entityType !== 'schedule_run' || !result.externalId) return;
        const [b] = await database.db
          .select()
          .from(bindings)
          .where(and(eq(bindings.projectId, row.projectId), eq(bindings.provider, row.provider)));
        if (!b) return;
        const issue = await (await forBinding(b)).getIssue(result.externalId);
        await ingest(ctx, b, `schedule:${b.id}:${issue.externalId}`, 'issue.scheduled', {
          source: 'poll',
          bindingId: b.id,
          issue,
        });
      },
    });
    const every = (ms: number, fn: () => Promise<unknown>) => {
      let busy = false;
      timers.push(
        setInterval(() => {
          if (busy) return;
          busy = true;
          fn()
            .catch((err) => logger.error({ err }, 'loop failed'))
            .finally(() => {
              busy = false;
            });
        }, ms),
      );
    };
    every(o.loops?.outboxMs ?? 500, async () => {
      if ((await sender.pass()) > 0) ctx.notify();
    });
    every(o.loops?.tickMs ?? 5_000, () => queue.send('tick', {}, { singletonKey: 'tick' }));
    every(o.loops?.schedulesMs ?? 30_000, async () => {
      if ((await schedulesJob(ctx)) > 0) ctx.notify();
    });
    every(o.loops?.reconcileMs ?? env.FACTORY_POLL_SECONDS * 1000, async () => {
      const verified = await database.db
        .select({ id: bindings.id })
        .from(bindings)
        .where(eq(bindings.status, 'verified'));
      for (const b of verified)
        await queue.send('reconcile', { bindingId: b.id }, { singletonKey: `reconcile:${b.id}` });
    });
  }

  return {
    ctx,
    get server() {
      return server;
    },
    async start(mode: Mode) {
      await migrateUp(database.db, o.migrationsFolder);
      await seedRoles(database.db, configDir);
      for (const p of await database.db.select().from(projects))
        await syncSchedules(database.db, p.id, configOf(p)).catch((err) =>
          logger.error({ err, project: p.slug }, 'schedules not synced'),
        );
      // Section 10.4: the Jev key is read from the environment once and kept encrypted from then on.
      if (env.JEV_API_KEY && (await secrets.get('jev-api-key')) !== env.JEV_API_KEY)
        await secrets.put('jev-api-key', env.JEV_API_KEY);
      await queue.start();
      for (const h of ['claude_code', 'codex'] as const) {
        ctx.harnessVersions[h] = await harnesses[h].version().catch(() => undefined);
      }
      ctx.containerRuntime = (await execVersion(env.FACTORY_CONTAINER_RUNTIME, ['version'])) !== null;
      logger.info(
        { harnesses: ctx.harnessVersions, container_runtime: ctx.containerRuntime },
        'harness versions',
      );
      // Section 10.1: check the pinned Jev model per project in the background; until it answers, calls proceed.
      void (async () => {
        for (const p of await database.db.select().from(projects))
          await jevHealth(ctx, p).catch((err) => logger.warn({ err, project: p.slug }, 'Jev check failed'));
      })();
      if (mode !== 'api') {
        await recover(ctx);
        await startWorkers();
      }
      if (mode !== 'worker') {
        server = await buildServer({ ctx, version: o.version ?? '0.1.0', listeners });
        await server.listen({ host: env.host, port: env.port });
      }
      started = mode;
    },
    async stop() {
      for (const t of timers) clearInterval(t);
      ctx.runs.killAll();
      if (server) await server.close();
      if (started) await queue.stop();
      await database.close();
    },
  };
}

/**
 * Section 6.4: on boot, runs still marked running with no live process become failed with error
 * orchestrator_restart (handled by R2), and jobs for in-flight states, needs_info's clarify run included, are
 * re-enqueued (duplicates are dropped by their singleton keys).
 */
export async function recover(ctx: AppContext): Promise<void> {
  const stale = await ctx.db
    .select()
    .from(runs)
    .where(inArray(runs.status, [...OPEN_RUNNING]));
  for (const r of stale) {
    if (ctx.runs.isLive(r.id)) continue;
    await ctx.db
      .update(runs)
      .set({ status: 'failed', error: 'orchestrator_restart', endedAt: new Date() })
      .where(eq(runs.id, r.id));
  }
  const stuck = await ctx.db
    .select()
    .from(tasks)
    .where(inArray(tasks.state, ['running', 'checking', 'deciding']));
  for (const t of stuck) {
    if (t.state === 'running')
      await ctx.engine.task(t.id, { type: 'run.failed', error: 'orchestrator_restart' });
    else {
      const n = (
        await ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from runs where task_id = ${t.id}`)
      ).rows[0]!.n;
      await ctx.queue.send(
        t.state === 'checking' ? 'checks' : 'act',
        { taskId: t.id, cycle: t.cycle },
        { singletonKey: `${t.state === 'checking' ? 'checks' : 'act'}:${t.id}:${t.cycle}:${n}` },
      );
    }
  }
  const items = await ctx.db
    .select()
    .from(workItems)
    .where(inArray(workItems.state, ['triaging', 'needs_info', 'planning', 'replanning', 'accepting']));
  for (const w of items) {
    const stamp = w.updatedAt.getTime();
    // The clarify job skips items whose questions were already queued, so this only reruns an interrupted one.
    if (w.state === 'needs_info')
      await ctx.queue.send('analyst', { workItemId: w.id }, { singletonKey: `analyst:${w.id}:${stamp}` });
    else if (w.state === 'triaging')
      await ctx.queue.send(
        'judge',
        { workItemId: w.id, checkpoint: 'intake.triage' },
        { singletonKey: `judge:${w.id}:intake.triage:${stamp}` },
      );
    else if (w.state === 'accepting')
      await ctx.queue.send('integrate', { workItemId: w.id }, { singletonKey: `integrate:${w.id}:${stamp}` });
    else {
      const mode = w.state === 'planning' ? 'plan' : 'replan';
      await ctx.queue.send(
        'supervisor',
        { workItemId: w.id, mode, note: null, attempt: 1 },
        { singletonKey: `supervisor:${w.id}:${mode}:${stamp}` },
      );
    }
  }
  if (stale.length || stuck.length || items.length)
    ctx.logger.info(
      { runs: stale.length, tasks: stuck.length, items: items.length },
      'recovered after restart',
    );
}

async function waitForEvent(
  database: Database,
  type: string,
  match: (d: Record<string, unknown>) => boolean,
  ms: number,
): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const rows = await database.db.execute<{ data: Record<string, unknown> }>(
      sql`select data from events where type = ${type} order by id desc limit 20`,
    );
    if (rows.rows.some((r) => match(r.data))) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
