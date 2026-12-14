import { createHash } from 'node:crypto';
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
  not,
  projects,
  runs,
  sql,
  tasks,
  workItems,
} from '@factory/db';
import { Engine } from '@factory/engine';
import { ClaudeCodeAdapter, CodexAdapter, type HarnessAdapter, type HarnessKind } from '@factory/harness';
import { type FactoryConfig, MAX_CLAUDE_CODE_SLOTS, loadPlaybooks, seedRoles } from '@factory/registry';
import {
  CachedTracker,
  GithubClient,
  LinearClient,
  type LinearRef,
  type TrackerClient,
  ghExec,
  linearTransport,
} from '@factory/trackers';
import { WorkspaceManager } from '@factory/workspace';
import type { FastifyInstance } from 'fastify';
import { syncClaudeAgents } from './agent-files';
import { releaseBudgetEscalations } from './budget-recovery';
import { consoleChannel } from './channels/console';
import { type ChannelJobData, channelJob, feishuChannel, runFeishuConsumer } from './channels/feishu';
import { type Lark, LarkCli } from './channels/lark';
import { handleTrackerComment } from './channels/tracker';
import {
  type AppContext,
  type BindingRow,
  type Judgments,
  type ProjectRow,
  RunRegistry,
  type Supervisor,
  configOf,
} from './context';
import { postMessage } from './conversation';
import { execVersion } from './doctor';
import { FactorySink } from './effects';
import type { Env } from './env';
import { GhBroker } from './gh-broker';
import { buildServer } from './http/server';
import { type InteractData, interactJob, interactLane } from './interaction';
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
import { LANED, Lanes } from './jobs/lanes';
import { integrateJob, killJob, tickJob } from './jobs/pipeline';
import { type JobQueue, PgBossQueue, type QueueName, lostJobLogger } from './jobs/queue';
import { type TidyData, tidyJob } from './jobs/tidy';
import { actJob, checksJob, harnessJob } from './jobs/work';
import { liveLease, newLeaseOwner, releaseOwner, startLeaseLoop } from './leases';
import { LogBuffer, type Logger, createLogger } from './logger';
import { type MaintenanceData, jevHealth, maintenanceJob } from './maintenance';
import { type NotifyData, notifyJob } from './notify';
import { OutboxSender } from './outbox';
import { type LearnJobData, learnJob } from './preferences';
import { RESUMABLE_ITEM_STATES, reapDeadRuns, resumeItemStep, resumeTask } from './resume';
import { releaseRetiredEscalations } from './retired';
import { schedulesJob, syncSchedules } from './schedules';
import { createJevJudgments, jevClientFor } from './strategies/jev';
import { roleTestJob } from './strategies/role-test';
import { createAgentSupervisor } from './strategies/supervisor';
import { taskMemory } from './task-memory';
import { fireDueTimers } from './timers';
import { isUsageLimited, loadLimits } from './usage-limit';
import { Watchdog, databaseProbe } from './watchdog';
import { type PrRefreshData, prRefreshJob, proposeFollowUps, remindWaiting } from './watchers';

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
  /** Docs/decisions/0054: the Feishu bot; tests give a stub. Default: lark-cli at FACTORY_FEISHU_CLI, if set. */
  lark?: Lark | null;
  /** Docs/decisions/0081: the `gh` the broker runs for agents (tests give a stub). Default: gh on PATH. */
  ghBin?: string;
  loops?: {
    outboxMs?: number;
    outboxIntervalMs?: number;
    tickMs?: number;
    reconcileMs?: number;
    schedulesMs?: number;
    watchMs?: number;
  };
  version?: string;
  /**
   * Docs/decisions/0072: write each published role as an agent file here (`factory start`: ~/.claude/agents). Unset,
   * nothing is written, as in tests.
   */
  claudeAgentsDir?: string | null;
  /**
   * Docs/decisions/0059: the watchdog. `healDatabase` is what the host can do when the database stops answering
   * (`factory start` restarts its embedded Postgres); `false` turns the watchdog off.
   */
  watchdog?: false | { healDatabase?: () => Promise<void>; intervalMs?: number; giveUpAfterMs?: number };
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
    // Docs/decisions/0087: a lost claim is not a queue error; it is said once a minute per queue.
    onLost: lostJobLogger(logger),
  });
  const secrets = new SecretStore(database.db, await SecretBox.fromBase64(env.FACTORY_SECRET_KEY));
  const configDir = o.configDir ?? env.FACTORY_CONFIG_DIR ?? join(process.cwd(), 'config');
  const fakeDir = env.FACTORY_FAKE_HARNESS;
  const fakeExtension = process.platform === 'win32' ? '.mjs' : '';
  // Docs/decisions/0081: agents' gh reads go through the broker, which listens once the HTTP server does.
  let brokerUrl: string | null = null;
  let stopLeases: (() => void) | null = null;
  const ghBroker = new GhBroker({
    url: () => brokerUrl,
    logger,
    ghBin: o.ghBin,
    async repoFor(runId) {
      const [r] = await database.db
        .select({ config: projects.config })
        .from(runs)
        .innerJoin(workItems, eq(workItems.id, runs.workItemId))
        .innerJoin(projects, eq(projects.id, workItems.projectId))
        .where(eq(runs.id, runId));
      if (!r) return null;
      const config = configOf({ config: r.config } as ProjectRow);
      if (config.bindings.github) return `${config.bindings.github.owner}/${config.bindings.github.repo}`;
      const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/.exec(
        config.bindings.repo_url ?? '',
      );
      return m ? `${m[1]}/${m[2]}` : null;
    },
  });
  const adapterOpts = {
    factoryHome: env.FACTORY_HOME,
    resolveSecret: async (name: string) => (await secrets.get(name)) ?? '',
    ghBroker,
  };
  const harnesses: Record<HarnessKind, HarnessAdapter> = {
    claude_code:
      o.harnesses?.claude_code ??
      new ClaudeCodeAdapter({
        ...adapterOpts,
        bin: fakeDir ? join(fakeDir, `claude${fakeExtension}`) : 'claude',
        agentDefinitions: env.FACTORY_CLAUDE_AGENTS_MODE === 'agent',
      }),
    codex:
      o.harnesses?.codex ??
      new CodexAdapter({ ...adapterOpts, bin: fakeDir ? join(fakeDir, `codex${fakeExtension}`) : 'codex' }),
  };
  const listeners = new Set<(projectId?: string) => void>();
  const trackerCache = new Map<string, TrackerClient>();
  const workspaceCache = new Map<string, WorkspaceManager>();

  const forBinding = async (binding: BindingRow): Promise<TrackerClient> => {
    if (o.trackerFactory) {
      const cached = trackerCache.get(binding.id);
      if (cached) return cached;
      // Docs/decisions/0075: issue reads are kept until the issue changes, for test trackers as for real ones.
      const client = new CachedTracker(await o.trackerFactory(binding));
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
    const wrapped = new CachedTracker(client);
    trackerCache.set(key, wrapped);
    return wrapped;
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
      let credentials: { username: string; password: string } | undefined;
      if (!remoteUrl && config.bindings.github) {
        const [b] = await database.db
          .select()
          .from(bindings)
          .where(and(eq(bindings.projectId, project.id), eq(bindings.provider, 'github')));
        const token = b?.secretId ? await secrets.getById(b.secretId) : null;
        remoteUrl = `https://github.com/${config.bindings.github.owner}/${config.bindings.github.repo}.git`;
        // Docs/decisions/0081: the token goes to the factory's own git commands, never into the clone's config.
        if (token) credentials = { username: 'x-access-token', password: token };
      }
      if (!remoteUrl) throw new Error(`project ${project.slug} has no repository`);
      const ws = new WorkspaceManager({
        factoryHome: env.FACTORY_HOME,
        projectSlug: project.slug,
        remoteUrl,
        defaultBranch: config.project.default_branch,
        ...(credentials ? { credentials } : {}),
      });
      workspaceCache.set(project.id, ws);
      return ws;
    },
    judgments: undefined as unknown as Judgments,
    supervisor: undefined as unknown as Supervisor,
    runs: new RunRegistry(),
    leaseOwner: newLeaseOwner(),
    ghBroker,
    containerRuntime: false,
    claudeAgentsDir: o.claudeAgentsDir ?? null,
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
    lark: o.lark !== undefined ? o.lark : env.FACTORY_FEISHU_CLI ? new LarkCli(env.FACTORY_FEISHU_CLI) : null,
    channels: [feishuChannel, consoleChannel],
    notify(projectId) {
      for (const l of listeners)
        try {
          l(projectId);
        } catch (err) {
          logger.warn({ err }, 'live event listener failed');
        }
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
  const consumer = new AbortController();
  let started: Mode | null = null;
  let watchdog: Watchdog | null = null;
  // Docs/decisions/0085: lanes hold slots in the database, so their limits hold across processes.
  const lanes = new Lanes({ db: database.db, owner: ctx.leaseOwner });

  let sender: OutboxSender;
  let stopOutbox: (() => Promise<void>) | undefined;
  async function startWorkers(): Promise<void> {
    const wrap =
      <T>(name: string, fn: (data: T) => Promise<void>) =>
      async (data: T) => {
        try {
          await fn(data);
        } catch (err) {
          // Docs/decisions/0076: a run that could not start for a usage limit: the same job runs at the reset.
          if (isUsageLimited(err)) {
            const at = err.until;
            await queue.send(name as QueueName, data as object, {
              singletonKey: `${name}:limit:${at.getTime()}:${createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)}`,
              startAfter: at,
            });
            logger.info(
              { job: name, harness: err.harness, until: at.toISOString() },
              'job waits for the usage limit',
            );
            return;
          }
          logger.error({ err, job: name, data }, 'job failed');
          throw err;
        }
      };
    // Docs/decisions/0060: these queues run jobs of several projects at once, each project in its own lane.
    // A job of another queue may share a lane (`pr-refresh` holds the item's merge worktree, as `integrate` does).
    const laned =
      <T extends { workItemId?: string; taskId?: string }>(
        lane: keyof typeof LANED,
        fn: (data: T) => Promise<unknown>,
        name: string = lane,
      ) =>
      (data: T) =>
        wrap(name, async (d: T) => {
          const project = await projectOfJob(database.db, d);
          await (project ? lanes.run(`${lane}:${project}`, LANED[lane].perProject, () => fn(d)) : fn(d));
        })(data);
    await queue.work(
      'memory',
      { concurrency: 4 },
      wrap('memory', async (d: { workItemId: string }) => {
        await taskMemory(ctx, { workItemId: d.workItemId });
      }),
    );
    // A recovered queue claim can overlap its original handler. Serialize each task cycle across workers,
    // then let the handler re-read the task state before it starts any paid work.
    const taskCycle =
      (step: 'checks' | 'act' | 'harness', fn: (data: { taskId: string; cycle: number }) => Promise<void>) =>
      (data: { taskId: string; cycle: number }) =>
        lanes.run(`${step}:task:${data.taskId}:${data.cycle}`, 1, () => fn(data));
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
      { concurrency: LANED.analyst.concurrency },
      laned('analyst', (d: { workItemId: string }) => analystJob(ctx, d)),
    );
    await queue.work(
      'learn',
      { concurrency: 1 },
      wrap('learn', (d: LearnJobData) => learnJob(ctx, d)),
    );
    await queue.work(
      'harness',
      { concurrency: MAX_CLAUDE_CODE_SLOTS + 4 },
      wrap(
        'harness',
        taskCycle('harness', (d) => harnessJob(ctx, d)),
      ),
    );
    await queue.work(
      'checks',
      { concurrency: LANED.checks.concurrency },
      laned(
        'checks',
        taskCycle('checks', (d) => checksJob(ctx, d)),
      ),
    );
    await queue.work(
      'act',
      { concurrency: LANED.act.concurrency },
      laned(
        'act',
        taskCycle('act', (d) => actJob(ctx, d)),
      ),
    );
    await queue.work(
      'integrate',
      { concurrency: LANED.integrate.concurrency },
      laned('integrate', (d: { workItemId: string }) => integrateJob(ctx, d)),
    );
    await queue.work(
      'checker',
      { concurrency: LANED.checker.concurrency },
      laned('checker', (d: { workItemId: string }) => checkerJob(ctx, d)),
    );
    await queue.work(
      'verify',
      { concurrency: 1 },
      wrap('verify', (d: { bindingId: string }) => verifyJob(ctx, d)),
    );
    await queue.work(
      'reconcile',
      { concurrency: 2 },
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
      'channel',
      { concurrency: 2 },
      wrap('channel', (d: ChannelJobData) => channelJob(ctx, d)),
    );
    // Docs/decisions/0059: the interaction layer's own lane, never behind the execution layer's queues.
    await queue.work(
      'interact',
      { concurrency: 4 },
      // Docs/decisions/0079, 0085: one liaison at a time per conversation, across processes (a lane lease); it
      // answers every message waiting there.
      wrap('interact', (d: InteractData) => lanes.run(interactLane(d), 1, () => interactJob(ctx, d))),
    );
    // Docs/decisions/0060: a pull request behind or conflicting with the default branch is brought up to date.
    await queue.work(
      'pr-refresh',
      { concurrency: 2 },
      laned('integrate', (d: PrRefreshData) => prRefreshJob(ctx, d), 'pr-refresh'),
    );
    // Docs/decisions/0069: a settled item's worktrees, branches and temporary files, in the item's integrate lane.
    await queue.work(
      'tidy',
      { concurrency: 1 },
      laned('integrate', (d: TidyData) => tidyJob(ctx, d), 'tidy'),
    );
    await queue.work(
      'kill',
      { concurrency: 1 },
      wrap('kill', (d: { workItemId?: string; taskId?: string; before?: string }) => killJob(ctx, d)),
    );

    sender = new OutboxSender(database.db, ctx.trackers.forProject, logger, {
      owner: ctx.leaseOwner,
      minIntervalMs: o.loops?.outboxIntervalMs,
      onSent: async (row, payload, result) => {
        // Docs/decisions/0058: a comment that asks or tells a person is a message, delivered on every channel.
        if (payload.op.op === 'comment.upsert') {
          await postMessage(ctx, row, payload.op.body);
          return;
        }
        // Docs/decisions/0024: the factory merged the PR itself, so the item is done.
        if (payload.op.op === 'pr.merge' && payload.link?.entityType === 'work_item') {
          await ctx.engine.workItem(
            payload.link.entityId,
            { type: 'pr.merged', hasWriteAccess: true },
            { data: { by: 'factory' } },
          );
          ctx.notify();
          return;
        }
        // A scheduled job's issue, or one a person requested on a channel (0058), becomes a work item right away
        // instead of at the next webhook or reconcile.
        const opened = payload.link?.entityType;
        if ((opened !== 'schedule_run' && opened !== 'channel_request') || !result.externalId) return;
        const [b] = await database.db
          .select()
          .from(bindings)
          .where(and(eq(bindings.projectId, row.projectId), eq(bindings.provider, row.provider)));
        if (!b) return;
        const issue = await (await forBinding(b)).getIssue(result.externalId);
        const scheduled = opened === 'schedule_run';
        await ingest(
          ctx,
          b,
          `${scheduled ? 'schedule' : 'request'}:${b.id}:${issue.externalId}`,
          scheduled ? 'issue.scheduled' : 'issue.requested',
          {
            source: 'poll',
            bindingId: b.id,
            issue,
          },
        );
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
    const interval = o.loops?.outboxMs ?? 500;
    let delay = interval;
    let timer: NodeJS.Timeout;
    let stopped = false;
    let current: Promise<void> | undefined;
    let wake = false;
    function schedule(ms: number) {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(pump, ms);
    }
    function pump() {
      if (current) {
        wake = true;
        return;
      }
      current = sender
        .pass()
        .then((sent) => {
          if (sent) ctx.notify();
          delay = sender.idle ? Math.min(10000, delay * 2) : interval;
        })
        .catch((err) => logger.error({ err }, 'outbox pass failed'))
        .finally(() => {
          current = undefined;
          schedule(wake ? 0 : delay);
          wake = false;
        });
    }
    // Notifications are delivered only after commit. Polling still covers lost notifications.
    const listener = await database.pool.connect();
    let listening = true;
    listener.on('error', (err) => {
      if (!listening) return;
      listening = false;
      listener.release(true);
      logger.warn({ err }, 'outbox notifications unavailable, polling');
    });
    listener.on('notification', () => schedule(0));
    await listener.query('listen factory_outbox');
    schedule(interval);
    stopOutbox = async () => {
      stopped = true;
      clearTimeout(timer);
      if (listening) {
        listening = false;
        listener.release(true);
      }
      await current;
    };
    every(o.loops?.tickMs ?? 5_000, () => queue.send('tick', {}, { singletonKey: 'tick' }));
    every(o.loops?.schedulesMs ?? 30_000, async () => {
      // A schedule that fails does not keep workers' timers from firing (docs/decisions/0086).
      try {
        if ((await schedulesJob(ctx)) > 0) ctx.notify();
      } catch (err) {
        logger.error({ err }, 'schedules pass failed');
      }
      // Docs/decisions/0083: workers' timers.
      await fireDueTimers(ctx);
    });
    // Docs/decisions/0060: people who do not answer, and follow-ups to propose.
    every(o.loops?.watchMs ?? 60_000, async () => {
      await remindWaiting(ctx);
      if ((await proposeFollowUps(ctx)) > 0) ctx.notify();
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
      // Docs/decisions/0076: a usage limit noted before a restart still holds.
      await loadLimits(ctx);
      await seedRoles(database.db, configDir);
      await syncClaudeAgents(ctx);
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
        // Docs/decisions/0085: this process's runs hold leases; kill requests reach them on each renewal.
        // Docs/decisions/0086: the lanes' slots are renewed with the runs, and every half minute the runs of a
        // process that died are failed and their items resumed, without waiting for the poll.
        let swept = 0;
        stopLeases = startLeaseLoop(
          database.db,
          ctx.leaseOwner,
          {
            liveIds: () => ctx.runs.liveIds(),
            abort: (id) => ctx.runs.abort(id),
            heldSlots: () => [...lanes.heldSlots(), ...(sender?.heldSlots() ?? [])],
          },
          logger,
          async () => {
            if (Date.now() - swept < 30_000) return;
            swept = Date.now();
            await reapDeadRuns(ctx);
          },
        );
        await recover(ctx);
        await startWorkers();
        // Docs/decisions/0054: one consumer receives every Feishu message for all projects.
        // Messages for chats no project names are recorded nowhere and ignored, so it runs whenever there is a bot.
        if (ctx.lark) void runFeishuConsumer(ctx, ctx.lark, consumer.signal);
      }
      if (o.watchdog !== false) {
        watchdog = new Watchdog(
          [databaseProbe(database.db, o.watchdog?.healDatabase, o.watchdog?.giveUpAfterMs)],
          logger,
          database.db,
          { intervalMs: o.watchdog?.intervalMs, notify: () => ctx.notify() },
        );
        watchdog.start();
      }
      if (mode !== 'worker') {
        server = await buildServer({ ctx, version: o.version ?? '0.1.0', listeners });
        await server.listen({ host: env.host, port: env.port });
        const address = server.server.address();
        // Agents reach the broker on the loopback address, whichever address the server listens on.
        if (
          address &&
          typeof address === 'object' &&
          ['127.0.0.1', '0.0.0.0', '::', '::1', 'localhost'].includes(env.host)
        )
          brokerUrl = `http://${address.family === 'IPv6' && env.host !== '0.0.0.0' ? '[::1]' : '127.0.0.1'}:${address.port}/internal/gh`;
      }
      started = mode;
    },
    async stop() {
      watchdog?.stop();
      await stopOutbox?.();
      stopLeases?.();
      for (const t of timers) clearInterval(t);
      consumer.abort();
      ctx.runs.killAll();
      brokerUrl = null;
      if (server) await server.close();
      if (started) await queue.stop();
      // Docs/decisions/0086: what this process still held, another one recovers at once, not a lease period later.
      if (started && started !== 'api')
        await releaseOwner(database.db, ctx.leaseOwner).catch((err) =>
          logger.warn({ err }, 'could not release leases'),
        );
      await database.close();
    },
  };
}

/**
 * Section 6.4, as amended by docs/decisions/0085: on boot, only work no live process holds is recovered. Active jobs
 * whose heartbeat lapsed (or that predate heartbeats) are failed, so their singleton keys can be sent again; runs
 * still marked running whose lease lapsed become failed with error orchestrator_restart (handled by R2); tasks with
 * neither a live run nor a job are resumed, and jobs for in-flight item states, needs_info's clarify run included,
 * are re-enqueued (duplicates are dropped by their singleton keys). Another process's live work is left alone.
 */
export async function recover(ctx: AppContext, now?: Date): Promise<void> {
  const queued = await ctx.queue.queued();
  const abandoned = queued.filter((j) => j.state === 'active' && !j.alive);
  if (abandoned.length) await ctx.queue.failAbandoned(abandoned, 'orchestrator_restart');
  const stale = await ctx.db
    .select()
    .from(runs)
    .where(and(inArray(runs.status, [...OPEN_RUNNING]), not(liveLease(now))));
  for (const r of stale) {
    if (ctx.runs.isLive(r.id)) continue;
    await ctx.db
      .update(runs)
      .set({ status: 'failed', error: 'orchestrator_restart', endedAt: new Date() })
      .where(eq(runs.id, r.id));
  }
  // A job another process still holds keeps its task (and item) busy.
  const busy = new Set<string>();
  for (const j of queued)
    if (j.state !== 'active' || j.alive)
      for (const k of ['workItemId', 'taskId'] as const)
        if (typeof j.data[k] === 'string') busy.add(j.data[k]);
  const live = new Set(
    (
      await ctx.db
        .select({ taskId: runs.taskId })
        .from(runs)
        .where(and(inArray(runs.status, [...OPEN_RUNNING]), liveLease(now)))
    ).map((r) => r.taskId),
  );
  const stuck = (
    await ctx.db
      .select()
      .from(tasks)
      .where(inArray(tasks.state, ['running', 'checking', 'deciding']))
  ).filter((t) => !busy.has(t.id) && !live.has(t.id));
  for (const t of stuck) await resumeTask(ctx, t, 'orchestrator_restart');
  const items = await ctx.db
    .select()
    .from(workItems)
    .where(
      inArray(
        workItems.state,
        RESUMABLE_ITEM_STATES.filter((s) => s !== 'in_progress'),
      ),
    );
  for (const w of items) if (!busy.has(w.id)) await resumeItemStep(ctx, w);
  // Docs/decisions/0066: work the retired change-size limit escalated is decided again.
  await releaseRetiredEscalations(ctx).catch((err) =>
    ctx.logger.error({ err }, 'could not release work escalated by a retired check'),
  );
  await releaseBudgetEscalations(ctx);
  if (abandoned.length || stale.length || stuck.length || items.length)
    ctx.logger.info(
      { jobs: abandoned.length, runs: stale.length, tasks: stuck.length, items: items.length },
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

/** The project a job belongs to, from its work item or task; null when neither exists any more. */
async function projectOfJob(
  db: Database['db'],
  d: { workItemId?: string; taskId?: string },
): Promise<string | null> {
  if (d.workItemId) {
    const [w] = await db
      .select({ p: workItems.projectId })
      .from(workItems)
      .where(eq(workItems.id, d.workItemId));
    return w?.p ?? null;
  }
  if (d.taskId) {
    const [t] = await db
      .select({ p: workItems.projectId })
      .from(tasks)
      .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
      .where(eq(tasks.id, d.taskId));
    return t?.p ?? null;
  }
  return null;
}
