// Runs one benchmark task through the whole factory (docs/decisions/0043): the real orchestrator in-process and the
// real `claude` CLI (or the fake harness in tests), against the fake tracker and a bare git remote, or a real GitHub
// repository (0047). The bench plays the person: it opens the issue, answers when the factory waits on a person and a
// reply is scripted, then judges.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  events,
  and,
  asc,
  decisions,
  eq,
  newId,
  plans,
  preferences,
  runs,
  tasks as taskRows,
  workItems,
} from '@factory/db';
import { ensureDatabase, resetDb } from '@factory/db/testing';
import { type AppOverrides, createApp } from '@factory/orchestrator/app';
import { loadEnv } from '@factory/orchestrator/env';
import { createLogger } from '@factory/orchestrator/logger';
import { integrationBranch } from '@factory/workspace';
import { parseDocument } from 'yaml';
import {
  BENCH_LABEL,
  type BenchHost,
  type BenchIssue,
  FakeHost,
  GithubHost,
  type GithubTarget,
} from './host';
import { type Outcome, type Score, score } from './score';
import { type BenchTask, REPO_ROOT, runProjectChecks, runVerify } from './tasks';

export { REPO_ROOT };
export const DEFAULT_BENCH_DATABASE_URL =
  process.env.BENCH_DATABASE_URL ?? 'postgres://factory:factory@127.0.0.1:5432/factory_bench';
/** The model the bench runs by default: a weaker one finds problems sooner (docs/decisions/0043). */
export const DEFAULT_BENCH_MODEL = 'claude-haiku-4-5';

export type RunOptions = {
  /** Claude model for every role; null keeps each role's own setting and the CLI default. */
  model: string | null;
  databaseUrl?: string;
  /** Where this task's result, log, transcripts and checkout go. */
  outDir: string;
  /** Work item budget (budgets.per_work_item_usd). */
  itemBudgetUsd?: number;
  /** Multiplies every seed role's max_cost_usd and max_minutes. */
  agentBudgetScale?: number;
  /** Jev key; absent means judgments fall back to the supervisor (section 10.4). */
  jevKey?: string | null;
  /** Overall limit; defaults to the task's timeout_minutes. */
  timeoutMinutes?: number;
  /** How long the bench waits in a state that waits on a person, with no scripted reply left, before stopping. */
  stallMinutes?: number;
  pollMs?: number;
  /** Ends the wait early (Ctrl-C): the task is judged on what it has, and the factory stops with its agents. */
  signal?: AbortSignal;
  /** Tests: the fake harness directory and in-process strategies. */
  fakeHarnessDir?: string;
  overrides?: Pick<AppOverrides, 'judgments' | 'supervisor'>;
  configDir?: string;
  /** Run on this GitHub repository instead of the fake tracker (docs/decisions/0047). */
  github?: GithubTarget;
  /** GitHub: leave the issue, sub-issues, pull request and branches open after judging (the trigger label still goes). */
  keep?: boolean;
  /** Merged over the project config (tests turn the checker off, for example). */
  projectOverrides?: { policies?: Record<string, unknown> };
  log?: (line: string) => void;
};

export type RunMetrics = {
  /** The work item's spent_usd: every run and judgment the factory paid for. */
  costUsd: number;
  minutes: number;
  runs: number;
  workerRuns: number;
  failedRuns: number;
  invalidOutputs: number;
  runsByRole: Record<string, { runs: number; costUsd: number; failed: number }>;
  plans: number;
  tasks: number;
  maxCycle: number;
  /** Act decisions as `<rule> <action> <task>` in order. */
  decisions: string[];
  humanTouches: number;
  commentsPosted: number;
  triageKind: string | null;
  /** Errors of failed runs, first line each, for the report. */
  runErrors: string[];
};

export type TaskResult = {
  id: string;
  title: string;
  expect: BenchTask['expect'];
  kind: BenchTask['kind'];
  model: string | null;
  startedAt: string;
} & Score & { outcome: Outcome; metrics: RunMetrics };

const WAITING_ON_PERSON = new Set(['needs_info', 'awaiting_human', 'escalated']);
const FINAL = new Set(['done', 'rejected', 'cancelled', 'failed', 'awaiting_approval']);
const WORKER_RUN_KINDS = new Set(['worker', 'reviewer', 'checker']);

/** A copy of `configDir` with every role's budget scaled, so a benchmark run is not cut short by a seed cap. */
export function scaledConfig(configDir: string, outDir: string, scale: number): string {
  const dest = join(outDir, 'config');
  rmSync(dest, { recursive: true, force: true });
  cpSync(configDir, dest, { recursive: true });
  if (scale === 1) return dest;
  const rolesDir = join(dest, 'roles');
  for (const role of readdirSync(rolesDir)) {
    const file = join(rolesDir, role, 'role.yaml');
    if (!existsSync(file)) continue;
    const doc = parseDocument(readFileSync(file, 'utf8'));
    for (const key of ['max_cost_usd', 'max_minutes'] as const) {
      const v = doc.getIn(['budget', key]);
      if (typeof v === 'number') doc.setIn(['budget', key], Math.round(v * scale * 100) / 100);
    }
    writeFileSync(file, doc.toString());
  }
  return dest;
}

export function projectConfig(task: BenchTask, host: BenchHost, o: RunOptions) {
  return {
    project: { slug: 'bench', name: `Bench ${task.id}`, timezone: 'UTC', default_branch: 'main' },
    bindings: host.bindings(),
    // On GitHub the bench has its own label, so a real `factory` issue in the repository is never picked up (0047).
    ...(host.kind === 'github' ? { triggers: { label: BENCH_LABEL } } : {}),
    checks: { test: task.checks.test },
    harnesses: {
      // Two agents at a time keeps a small host responsive; Codex stays off (docs/decisions/0042).
      claude_code: { pinned_version: null, slots: 2, model: o.model },
      codex: { pinned_version: null, slots: 0 },
      allow_unpinned: true,
    },
    budgets: {
      per_work_item_usd: o.itemBudgetUsd ?? 20,
      daily_usd: Math.max(100, (o.itemBudgetUsd ?? 20) * 5),
      task_wall_clock_minutes: 60,
    },
    // A person reviews every benchmark pull request: the bench never merges into a real repository.
    policies: {
      max_parallel_tasks: 2,
      auto_merge: false,
      // Docs/decisions/0051: a red_branch task needs the factory to watch its default branch.
      watch_default_branch: task.trigger === 'red_branch',
      ...o.projectOverrides?.policies,
      ...(host.kind === 'github' ? { auto_merge: false } : {}),
    },
  };
}

export async function runTask(task: BenchTask, o: RunOptions): Promise<TaskResult> {
  const log = o.log ?? (() => {});
  const started = Date.now();
  mkdirSync(o.outDir, { recursive: true });
  const home = join(o.outDir, 'home');
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const databaseUrl = o.databaseUrl ?? DEFAULT_BENCH_DATABASE_URL;
  await ensureDatabase(databaseUrl);
  await (await resetDb(databaseUrl)).close();

  const configDir = scaledConfig(o.configDir ?? join(REPO_ROOT, 'config'), o.outDir, o.agentBudgetScale ?? 3);
  // Docs/decisions/0053: a red_branch task starts green; the bench breaks the default branch once the factory watches.
  const startFiles = task.trigger === 'red_branch' ? task.baseFiles : task.repoFiles;
  const host: BenchHost = o.github ? new GithubHost(o.github) : new FakeHost(startFiles, task.id);
  const tracker = host.fakeTracker();
  const env = loadEnv({
    DATABASE_URL: databaseUrl,
    FACTORY_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
    FACTORY_ADMIN_TOKEN: 'bench-admin-token',
    FACTORY_HOME: home,
    FACTORY_BIND: '127.0.0.1:0',
    LOG_LEVEL: 'info',
    ...(o.jevKey ? { JEV_API_KEY: o.jevKey } : {}),
    ...(o.fakeHarnessDir ? { FACTORY_FAKE_HARNESS: o.fakeHarnessDir } : {}),
  });
  const logger = createLogger('info', { stdout: false, file: join(o.outDir, 'factory.log') });
  const app = await createApp(env, {
    logger,
    configDir,
    ...(tracker ? { trackerFactory: async () => tracker } : {}),
    queuePollSeconds: 0.5,
    // GitHub's API limit is per hour: poll it every 20 s; the bench asks for a reconcile after each of its own writes.
    loops: {
      outboxMs: 200,
      outboxIntervalMs: 200,
      tickMs: 1000,
      reconcileMs: host.kind === 'github' ? 20_000 : 5000,
    },
    ...o.overrides,
  });
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.server!.inject({
      method: method as 'GET',
      url,
      headers: { authorization: 'Bearer bench-admin-token' },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    if (res.statusCode >= 400) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    return res.body ? JSON.parse(res.body) : null;
  };

  let humanTouches = 0;
  let timedOut = false;
  let itemId: string | null = null;
  let issue: BenchIssue | null = null;
  try {
    if (task.sandbox && host.kind === 'github') {
      host.resetMain(startFiles);
      log(`${task.id}: reset the sandbox's default branch to the task's starting files`);
    }
    await app.start('all');
    const project = (await request('POST', '/api/projects', { config: projectConfig(task, host, o) })) as {
      id: string;
    };
    if (task.preferences.length)
      await app.ctx.db.insert(preferences).values(
        task.preferences.map((p, i) => ({
          id: newId(),
          projectId: project.id,
          number: i + 1,
          title: p.title,
          decision: p.decision,
          author: 'bench',
        })),
      );
    const binding = (await request('POST', `/api/projects/${project.id}/bindings/github`, {
      token: host.bindingToken(),
    })) as { id: string };
    await until(async () => {
      const list = (await request('GET', '/api/projects')) as Array<{ bindings: Array<{ status: string }> }>;
      return list[0]?.bindings[0]?.status === 'verified';
    }, 120_000);

    const reconcile = () => request('POST', `/api/bindings/${binding.id}/reconcile`);
    if (task.trigger === 'red_branch') {
      // Docs/decisions/0053: nobody opens an issue. The default branch goes red; the factory must notice and act.
      host.pushFiles(task.setupFiles, 'Break the default branch (autofactory benchmark)');
      log(`${task.id}: pushed a commit that breaks the default branch`);
      await app.ctx.queue.send(
        'maintenance',
        { job: 'main-health', projectId: project.id, runAt: new Date().toISOString() },
        { singletonKey: `bench-main-health:${project.id}` },
      );
      let row: typeof workItems.$inferSelect | undefined;
      await until(
        async () => {
          await reconcile();
          [row] = await app.ctx.db.select().from(workItems).where(eq(workItems.projectId, project.id));
          return Boolean(row);
        },
        10 * 60_000,
        host.kind === 'github' ? 15_000 : 1000,
      );
      issue = { externalId: row!.externalId, externalKey: row!.externalKey, url: row!.url };
      log(
        `${task.id}: the factory opened ${issue.externalKey} itself${host.kind === 'github' ? ` ${issue.url}` : ''}`,
      );
    } else {
      issue = await host.openIssue(task.title, task.body);
      await reconcile();
      log(`${task.id}: opened ${issue.externalKey}${host.kind === 'github' ? ` ${issue.url}` : ''}`);
    }
    const opened = issue;
    // Docs/decisions/0053: the person's steps on the ready pull request, and whether the item left awaiting approval
    // since the last one (so the bench never merges before the factory acted on its comment).
    const prSteps = [
      ...(task.after_pr?.comment ? [{ kind: 'comment' as const, body: task.after_pr.comment }] : []),
      ...(task.after_pr && task.after_pr.finish !== 'leave' ? [{ kind: task.after_pr.finish }] : []),
    ];
    let leftSinceStep = true;

    const deadline = started + (o.timeoutMinutes ?? task.timeout_minutes) * 60_000;
    const stallMs = (o.stallMinutes ?? 4) * 60_000;
    const replied = new Set<string>();
    let state: string | null = null;
    let since = Date.now();
    for (;;) {
      if (o.signal?.aborted) {
        timedOut = true;
        log(`${task.id}: stopped by the operator in ${state}`);
        break;
      }
      if (Date.now() > deadline) {
        timedOut = true;
        log(`${task.id}: timed out in ${state}`);
        break;
      }
      const [item] = await app.ctx.db
        .select()
        .from(workItems)
        .where(eq(workItems.externalId, issue.externalId));
      itemId = item?.id ?? null;
      const now = item?.state ?? null;
      if (now !== state) {
        log(`${task.id}: ${state ?? '-'} → ${now}`);
        state = now;
        since = Date.now();
        if (state !== 'awaiting_approval') leftSinceStep = true;
      }
      if (state === 'awaiting_approval' && prSteps.length) {
        if (leftSinceStep && (await host.prUrl(opened))) {
          const step = prSteps.shift()!;
          leftSinceStep = step.kind !== 'comment';
          humanTouches += 1;
          if (step.kind === 'comment') await host.prComment(opened, step.body);
          else await host.prFinish(opened, step.kind);
          await reconcile();
          log(
            `${task.id}: ${step.kind === 'comment' ? 'commented in the pull request' : `${step.kind}d the pull request`} as the person`,
          );
          since = Date.now();
        } else if (Date.now() - since > stallMs) {
          log(`${task.id}: the pull request comment changed nothing in ${o.stallMinutes ?? 4} min; stopping`);
          break;
        }
        await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
        continue;
      }
      if (state === 'awaiting_approval' && task.after_pr && task.after_pr.finish !== 'leave') {
        // The merge or close is done; wait for the factory to see it (done or rejected).
        if (Date.now() - since > stallMs) {
          log(
            `${task.id}: still awaiting approval ${o.stallMinutes ?? 4} min after the pull request was finished; stopping`,
          );
          break;
        }
        await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
        continue;
      }
      if (state && FINAL.has(state)) {
        // The PR is opened through the outbox after the state change; give it a moment.
        if (state === 'awaiting_approval')
          await until(
            async () => (await host.prUrl(opened)) !== null,
            60_000,
            host.kind === 'github' ? 5000 : 250,
          ).catch(() => {});
        break;
      }
      if (state && WAITING_ON_PERSON.has(state)) {
        const reply = task.replies[state as keyof BenchTask['replies']];
        if (reply && !replied.has(state)) {
          // A person answers the factory's questions, so wait until they are posted (0048: the learn run reads them).
          if (state === 'needs_info')
            await until(
              async () => (await host.factoryComments(opened)).some((c) => c.includes('step=clarify')),
              120_000,
              host.kind === 'github' ? 5000 : 250,
            ).catch(() => log(`${task.id}: no questions posted within 2 min; replying anyway`));
          replied.add(state);
          humanTouches += 1;
          await host.comment(issue, reply);
          await reconcile();
          log(`${task.id}: replied as the person in ${state}`);
          since = Date.now();
        } else if (Date.now() - since > stallMs) {
          log(`${task.id}: still ${state} after ${o.stallMinutes ?? 4} min with nothing to reply; stopping`);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
    }

    const outcome = await collectOutcome(app.ctx.db, task, {
      itemId,
      host,
      issue,
      checkoutDir: join(o.outDir, 'checkout'),
      timedOut,
    });
    const metrics = await collectMetrics(
      app.ctx.db,
      itemId,
      outcome.botComments.length,
      humanTouches,
      started,
    );
    const s = score(task, outcome);
    const result: TaskResult = {
      id: task.id,
      title: task.title,
      expect: task.expect,
      kind: task.kind,
      model: o.model,
      startedAt: new Date(started).toISOString(),
      ...s,
      outcome,
      metrics,
    };
    writeFileSync(join(o.outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    log(`${task.id}: ${s.success ? 'PASS' : 'FAIL'} ${s.reason} ($${metrics.costUsd.toFixed(2)})`);
    return result;
  } finally {
    await app.stop().catch(() => {});
    const artifacts = join(home, 'artifacts');
    if (existsSync(artifacts)) cpSync(artifacts, join(o.outDir, 'artifacts'), { recursive: true });
    // Worktrees and the clone are large and rebuilt next time; transcripts and reports are kept. A project's runs and
    // checkouts are in projects/<slug>/ (docs/decisions/0057).
    rmSync(join(home, 'workspaces'), { recursive: true, force: true });
    const projectsDir = join(home, 'projects');
    for (const slug of existsSync(projectsDir) ? readdirSync(projectsDir) : []) {
      const runsDir = join(projectsDir, slug, 'runs');
      if (existsSync(runsDir)) cpSync(runsDir, join(o.outDir, 'artifacts'), { recursive: true });
      rmSync(join(projectsDir, slug, 'workspace'), { recursive: true, force: true });
    }
    // After the factory stopped, so it does not react to its issue closing.
    for (const line of await host.cleanup(issue, o.keep ?? false).catch((err) => [`cleanup failed: ${err}`]))
      log(`${task.id}: ${line}`);
  }
}

async function until(fn: () => Promise<boolean>, ms: number, everyMs = 250): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error('bench: timed out waiting');
}

type Db = Awaited<ReturnType<typeof createApp>>['ctx']['db'];

async function collectOutcome(
  db: Db,
  task: BenchTask,
  p: {
    itemId: string | null;
    host: BenchHost;
    issue: BenchIssue;
    checkoutDir: string;
    timedOut: boolean;
  },
): Promise<Outcome> {
  const timeline = p.itemId
    ? await db
        .select()
        .from(events)
        .where(and(eq(events.workItemId, p.itemId), eq(events.type, 'work_item.state')))
        .orderBy(asc(events.id))
    : [];
  const states = timeline.map((e) => String((e.data as { to: string }).to));
  const [item] = p.itemId ? await db.select().from(workItems).where(eq(workItems.id, p.itemId)) : [];
  const firstAsk = timeline.find((e) => (e.data as { to: string }).to === 'needs_info')?.createdAt ?? null;
  let workerRunsBeforeAsk: number | null = null;
  if (firstAsk && p.itemId) {
    const before = await db.select().from(runs).where(eq(runs.workItemId, p.itemId));
    workerRunsBeforeAsk = before.filter(
      // Runs of plan tasks only: the analyst's clarify run writes the questions and has no task.
      (r) => r.taskId !== null && WORKER_RUN_KINDS.has(r.kind) && r.createdAt.getTime() < firstAsk.getTime(),
    ).length;
  }
  const escalations = p.itemId
    ? (
        await db
          .select()
          .from(decisions)
          .where(and(eq(decisions.workItemId, p.itemId), eq(decisions.action, 'escalate')))
      ).length + states.filter((s) => s === 'escalated').length
    : 0;

  const branch = item ? integrationBranch(item.externalKey) : null;
  const git = (args: string[], cwd?: string) => p.host.git(args, cwd);
  const heads = git(['ls-remote', '--heads', p.host.remote()]);
  const branchExists = Boolean(branch && heads.includes(`refs/heads/${branch}`));
  rmSync(p.checkoutDir, { recursive: true, force: true });
  git(['clone', '-q', p.host.remote(), p.checkoutDir]);
  let srcChanged: string[] = [];
  if (branchExists && branch) {
    git(['checkout', '-q', branch], p.checkoutDir);
    srcChanged = git(
      ['diff', '--name-only', `origin/main...origin/${branch}`, '--', ...task.source_paths],
      p.checkoutDir,
    )
      .split('\n')
      .filter(Boolean);
  }
  const shouldVerify = Object.keys(task.verifyFiles).length && (branchExists || task.expect === 'no_change');
  // The project's own checks first, before the hidden tests are copied in next to them.
  const projectChecks = branchExists ? runProjectChecks(task, p.checkoutDir) : null;
  const verify = shouldVerify ? runVerify(task, p.checkoutDir) : null;
  return {
    finalState: item?.state ?? null,
    states,
    timedOut: p.timedOut,
    prUrl: await p.host.prUrl(p.issue),
    branchExists,
    verify,
    projectChecks,
    srcChanged,
    botComments: await p.host.factoryComments(p.issue),
    preferencesRecorded: p.itemId
      ? (
          await db
            .select({ title: preferences.title, decision: preferences.decision })
            .from(preferences)
            .where(eq(preferences.workItemId, p.itemId))
        ).map((r) => ({ title: r.title, decision: r.decision }))
      : [],
    workerRunsBeforeAsk,
    escalations,
  };
}

async function collectMetrics(
  db: Db,
  itemId: string | null,
  commentsPosted: number,
  humanTouches: number,
  started: number,
): Promise<RunMetrics> {
  const minutes = Math.round(((Date.now() - started) / 60_000) * 10) / 10;
  const empty: RunMetrics = {
    costUsd: 0,
    minutes,
    runs: 0,
    workerRuns: 0,
    failedRuns: 0,
    invalidOutputs: 0,
    runsByRole: {},
    plans: 0,
    tasks: 0,
    maxCycle: 0,
    decisions: [],
    humanTouches,
    commentsPosted,
    triageKind: null,
    runErrors: [],
  };
  if (!itemId) return empty;
  const [item] = await db.select().from(workItems).where(eq(workItems.id, itemId));
  const itemRuns = await db
    .select()
    .from(runs)
    .where(eq(runs.workItemId, itemId))
    .orderBy(asc(runs.createdAt));
  const itemTasks = await db.select().from(taskRows).where(eq(taskRows.workItemId, itemId));
  const itemPlans = await db.select().from(plans).where(eq(plans.workItemId, itemId));
  const itemDecisions = await db
    .select()
    .from(decisions)
    .where(eq(decisions.workItemId, itemId))
    .orderBy(asc(decisions.createdAt));
  const keyOf = new Map(itemTasks.map((t) => [t.id, t.key]));
  const byRole: RunMetrics['runsByRole'] = {};
  const failed = new Set(['failed', 'timeout', 'invalid_output', 'cancelled']);
  for (const r of itemRuns) {
    const role = r.kind === 'jev_fallback' ? 'jev_fallback' : r.roleId;
    const entry = byRole[role] ?? { runs: 0, costUsd: 0, failed: 0 };
    byRole[role] = entry;
    entry.runs += 1;
    entry.costUsd += Number((r.usage as { cost_usd?: number } | null)?.cost_usd ?? 0);
    if (failed.has(r.status)) entry.failed += 1;
  }
  for (const e of Object.values(byRole)) e.costUsd = Math.round(e.costUsd * 10000) / 10000;
  return {
    ...empty,
    costUsd: Number(item?.spentUsd ?? 0),
    runs: itemRuns.length,
    workerRuns: itemRuns.filter((r) => WORKER_RUN_KINDS.has(r.kind)).length,
    failedRuns: itemRuns.filter((r) => failed.has(r.status)).length,
    invalidOutputs: itemRuns.filter((r) => r.status === 'invalid_output').length,
    runsByRole: byRole,
    plans: itemPlans.length,
    tasks: itemTasks.length,
    maxCycle: Math.max(0, ...itemTasks.map((t) => t.cycle)),
    decisions: itemDecisions.map(
      (d) => `${d.ruleId ?? d.decidedBy} ${d.action}${d.taskId ? ` ${keyOf.get(d.taskId) ?? '?'}` : ''}`,
    ),
    commentsPosted,
    triageKind: item?.kind ?? null,
    runErrors: itemRuns
      .filter((r) => failed.has(r.status) && r.error)
      .map((r) => `${r.roleId}: ${String(r.error).split('\n')[0]!.slice(0, 200)}`),
  };
}
