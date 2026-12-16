import type { Decision, ItemDecision, Plan } from '@factory/contracts';
import {
  type Database,
  type Db,
  type EventInput,
  type SecretStore,
  appendEvent,
  type bindings,
  eq,
  projects,
} from '@factory/db';
import type { Engine, TaskRow, WorkItemRow } from '@factory/engine';
import type { ContainerOptions, HarnessAdapter, HarnessEvent, HarnessKind } from '@factory/harness';
import { type FactoryConfig, type Playbook, isSmallIssue, parseFactoryConfig } from '@factory/registry';
import type { NormalizedComment, Provider, TrackerClient } from '@factory/trackers';
import type { WorkspaceManager } from '@factory/workspace';
import type { Channel } from './channels/channel';
import type { Lark } from './channels/lark';
import type { Env } from './env';
import type { GhBroker } from './gh-broker';
import type { JobQueue } from './jobs/queue';
import type { LogBuffer, Logger } from './logger';
import type { ReviewedPreference } from './preference-review';
import { saveLimit } from './usage-limit';

export type BindingRow = typeof bindings.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;

export type TriageResult = {
  route: 'auto' | 'supervisor' | 'human';
  kind: 'idea' | 'feature' | 'bug' | 'refactor' | 'docs' | 'ops' | 'question' | 'out_of_scope' | 'scheduled';
  readiness: number;
  size: string | null;
  highRisk: boolean;
  areas: string[];
  duplicateOf: string | null;
  duplicateAboveAuto: boolean;
  reason: string;
  judgmentId: string | null;
  /** Scheduled items: the schedule's playbook (section 9.3, "the schedule's own playbook"). */
  playbook?: string;
};

/** What check.acceptance judges: a task, or the work item's checker run (docs/decisions/0029, no task id). */
export type AcceptanceSubject = { id: string | null; key: string; title: string; acceptance: unknown };

export type AcceptanceInput = {
  project: ProjectRow;
  item: WorkItemRow;
  task: AcceptanceSubject;
  cycle: number;
  report: unknown;
  checks: Array<{ name: string; ok: boolean; summary: string; tail: string | null }>;
  diffStat: string;
  /** The files of `diffStat`, when the report does not list them (a review, docs/decisions/0031). */
  changedFiles?: string[];
  /** Docs/decisions/0078: the change's patch, cut to fit (diffExcerpt); the evidence's files first. */
  patch?: string;
  /**
   * Docs/decisions/0131: what the reporting agent actually ran, from its transcript (observedText), so a judgment can
   * tell verification that happened from verification that is only claimed.
   */
  observed?: string;
};

/** Typed judgments at named checkpoints (section 10). M1 uses SkeletonJudgments; M2 uses Jev. */
export interface Judgments {
  triage(project: ProjectRow, item: WorkItemRow): Promise<TriageResult>;
  /** check.acceptance for one task cycle; the answers are stored and later read with acceptanceFor(). */
  acceptance(input: AcceptanceInput): Promise<Array<{ id: string; p: number; judgmentId: string | null }>>;
  acceptanceFor(
    project: ProjectRow,
    item: WorkItemRow,
    task: TaskRow,
    cycle: number,
  ): Promise<Array<{ id: string; p: number; judgmentId: string | null }>>;
  failureClass(
    input: AcceptanceInput & { task: TaskRow; lastDecision: string | null },
  ): Promise<{ probs: Record<string, number>; judgmentId: string | null }>;
}

export type PlanOutcome =
  | { ok: true; plan: Plan; runId: string | null }
  | { ok: false; errors: string[]; runId: string | null; terminal?: boolean };

/** Supervisor decision points (section 11). */
export interface Supervisor {
  /** False only for the fixed M1 planner, whose single-task plan does not follow playbooks. */
  readonly followsPlaybooks: boolean;
  plan(
    project: ProjectRow,
    item: WorkItemRow,
    mode: 'plan' | 'replan',
    note: string | null,
    attempt: number,
  ): Promise<PlanOutcome>;
  /** `recover` resolves an escalation without a person (docs/decisions/0022). */
  decide(
    project: ProjectRow,
    item: WorkItemRow,
    task: TaskRow,
    briefing: string,
    mode?: 'decide' | 'recover',
  ): Promise<{ decision: Decision; runId: string | null }>;
  triage(project: ProjectRow, item: WorkItemRow): Promise<TriageResult>;
  /**
   * Docs/decisions/0131: the work item's decision after its Check phase (rule C5), from the observed facts. Absent on
   * strategies without an agent (the fixed M1 planner); then the item keeps the earlier rules' outcome.
   */
  decideItem?(
    project: ProjectRow,
    item: WorkItemRow,
    facts: string,
    cwd: string | undefined,
  ): Promise<{ decision: ItemDecision | null; runId: string | null; error: string | null }>;
  /**
   * Docs/decisions/0048: what a person's reply decides for later work in the project, if anything. Absent on
   * strategies that do not learn (the fixed M1 planner).
   */
  learn?(
    project: ProjectRow,
    item: WorkItemRow,
    input: LearnInput,
  ): Promise<{ preferences: Array<{ title: string; decision: string }>; runId: string | null }>;
  /** Docs/decisions/0082: proposed merges and supersessions of the project's active preferences. */
  reviewPreferences?(
    project: ProjectRow,
    active: ReviewedPreference[],
  ): Promise<{ changes: unknown[]; runId: string | null }>;
}

/** A person's reply, what the factory had asked or reported before it, and the preferences already recorded. */
export type LearnInput = {
  reply: { author: string; body: string; kind: 'reply' | 'replan' };
  asked: string | null;
  existing: Array<{ number: number; title: string; decision: string }>;
};

/** Abort handles for runs executing in this process (kill on stop, pause and supersede). */
export class RunRegistry {
  private readonly runs = new Map<
    string,
    {
      controller: AbortController;
      workItemId: string;
      taskId: string | null;
      harness: HarnessKind | null;
      startedAt: number;
    }
  >();
  /** `harness`: the CLI the run uses; null for work that is not an agent run (a task's checks). */
  register(
    runId: string,
    workItemId: string,
    taskId: string | null,
    harness: HarnessKind | null = null,
  ): AbortController {
    const controller = new AbortController();
    this.runs.set(runId, { controller, workItemId, taskId, harness, startedAt: Date.now() });
    return controller;
  }
  /**
   * Docs/decisions/0077: agent runs on `harness` that are not a task's (supervisor, checker, analyst, investigation,
   * conversation). With the running tasks, they fill the harness's slots.
   */
  controlRuns(harness: HarnessKind): number {
    let n = 0;
    for (const r of this.runs.values()) if (r.harness === harness && r.taskId === null) n++;
    return n;
  }
  release(runId: string): void {
    this.runs.delete(runId);
  }
  /** Docs/decisions/0085: the runs this process holds leases for. */
  liveIds(): string[] {
    return [...this.runs.keys()];
  }
  /** Docs/decisions/0085: aborts one run this process executes (a kill request from any process). */
  abort(runId: string): boolean {
    const r = this.runs.get(runId);
    if (!r || r.controller.signal.aborted) return false;
    r.controller.abort();
    return true;
  }
  isLive(runId: string): boolean {
    return this.runs.has(runId);
  }
  /** Whether any run of the work item (a task run, a planning or checker run) is executing in this process. */
  hasLive(workItemId: string): boolean {
    for (const r of this.runs.values()) if (r.workItemId === workItemId) return true;
    return false;
  }
  killAll(): number {
    for (const r of this.runs.values()) r.controller.abort();
    return this.runs.size;
  }
  kill(filter: { workItemId?: string; taskId?: string; before?: string }): number {
    let n = 0;
    const before = filter.before ? new Date(filter.before).getTime() : Number.POSITIVE_INFINITY;
    for (const r of this.runs.values()) {
      if (r.startedAt > before) continue;
      if (
        (filter.workItemId && r.workItemId === filter.workItemId) ||
        (filter.taskId && r.taskId === filter.taskId)
      ) {
        r.controller.abort();
        n++;
      }
    }
    return n;
  }
}

export type Registry = {
  configDir: string;
  playbooks: Map<string, Playbook>;
};

export type AppContext = {
  env: Env;
  logger: Logger;
  /** Recent log records for the console's Logs screen (docs/decisions/0016). */
  logs: LogBuffer;
  database: Database;
  db: Db;
  queue: JobQueue;
  engine: Engine;
  secrets: SecretStore;
  registry: Registry;
  harnesses: Record<HarnessKind, HarnessAdapter>;
  harnessVersions: Partial<Record<HarnessKind, string>>;
  /** Jev model check results by `base_url|model` (section 10.1); false means judgments use the fallback. */
  jevModels: Map<string, boolean>;
  trackers: {
    forProject(projectId: string, provider: Provider): Promise<TrackerClient | null>;
    forBinding(binding: BindingRow): Promise<TrackerClient>;
  };
  workspace(project: ProjectRow): Promise<WorkspaceManager>;
  judgments: Judgments;
  supervisor: Supervisor;
  runs: RunRegistry;
  /** Docs/decisions/0085: this process, as the owner of the run leases it renews. */
  leaseOwner: string;
  /** Docs/decisions/0081: agents' `gh` reads, with the operator's login; absent in contexts built by hand. */
  ghBroker?: GhBroker;
  /** Whether FACTORY_CONTAINER_RUNTIME answered at start; roles with `workspace: container` need it (0020). */
  containerRuntime: boolean;
  /** Docs/decisions/0072: where published roles are written as Claude Code agent files; null: nowhere. */
  claudeAgentsDir: string | null;
  /** Until when each harness's account is out of usage (decision 0019); new runs wait. In memory only. */
  usageLimitedUntil: Partial<Record<HarnessKind, Date>>;
  /** Installed, matching the pin unless allow_unpinned (section 8.4), and not at its usage limit (0019). */
  harnessAvailable(h: HarnessKind, config: FactoryConfig): boolean;
  /** A comment on a tracked issue: commands (section 7.5) or new information for needs_info. */
  handleComment(workItemId: string, comment: NormalizedComment, tracker: TrackerClient): Promise<void>;
  /** Wakes /api/stream listeners after events rows are written. */
  notify(projectId?: string): void;
  /** Docs/decisions/0054: the Feishu bot (FACTORY_FEISHU_CLI), or null when the factory has none. */
  lark: Lark | null;
  /** Docs/decisions/0058: the channels besides the tracker that people use; each delivers what the factory posts. */
  channels: readonly Channel[];
};

/**
 * The container a worker run uses: the project's Docker sandbox, or a role that asks for `workspace: container`.
 * Undefined means the local worktree (the default).
 */
export function sandboxFor(
  env: Pick<Env, 'FACTORY_RUNNER_IMAGE' | 'FACTORY_CONTAINER_RUNTIME'>,
  config: FactoryConfig,
  role: { workspace: string },
): ContainerOptions | undefined {
  if (config.sandbox.mode !== 'docker' && role.workspace !== 'container') return undefined;
  return {
    image: config.sandbox.image ?? env.FACTORY_RUNNER_IMAGE,
    network: config.sandbox.network,
    proxy: config.sandbox.proxy ?? undefined,
    runtime: env.FACTORY_CONTAINER_RUNTIME,
  };
}

export async function loadProject(
  db: Db,
  projectId: string,
): Promise<{ project: ProjectRow; config: FactoryConfig }> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!project) throw new Error(`project ${projectId} not found`);
  return { project, config: parseFactoryConfig(project.config) };
}

export const configOf = (project: ProjectRow): FactoryConfig => parseFactoryConfig(project.config);

/** The tracker a project's own issues go to: requests (docs/decisions/0058), schedules, a red default branch. */
export function issueProvider(config: FactoryConfig): Provider | null {
  return config.bindings.github ? 'github' : config.bindings.linear ? 'linear' : null;
}

/** The playbook a work item follows: its kind's, or for scheduled items the schedule's own. */
export function playbookFor(
  registry: Pick<Registry, 'playbooks'>,
  item: Pick<WorkItemRow, 'kind' | 'triage'>,
): Playbook | null {
  const name =
    item.kind === 'scheduled' ? (item.triage as { playbook?: string } | null)?.playbook : item.kind;
  return name ? (registry.playbooks.get(name) ?? null) : null;
}

/**
 * Docs/decisions/0066: the playbook's small-issue path applies: a small, low-risk issue whose merged work the checker
 * verifies (items of kind question and idea skip the checker, so never take it).
 */
export function smallIssue(
  playbook: Playbook | null,
  item: Pick<WorkItemRow, 'kind' | 'triage'>,
  config: FactoryConfig,
): boolean {
  const checkerOn = config.policies.checker && !['question', 'idea'].includes(item.kind ?? '');
  if (playbook?.enforcement === 'recommended') return false;
  return isSmallIssue(
    playbook,
    item.triage as { size?: string | null; highRisk?: boolean } | null,
    checkerOn,
  );
}

/** Without a reported reset time, a usage-limited harness is tried again after this long (0019). */
export const USAGE_LIMIT_FALLBACK_MS = 15 * 60_000;

/** Records a run that hit the account's usage limit, so runs on that harness wait until it resets (0019). */
export function noteUsageLimit(
  ctx: Pick<AppContext, 'usageLimitedUntil' | 'logger'> & Partial<Pick<AppContext, 'db'>>,
  harness: HarnessKind,
  result: { usageLimit?: { resetsAt: string | null } },
): void {
  if (!result.usageLimit) return;
  const at = result.usageLimit.resetsAt;
  const until = at ? new Date(at) : new Date(Date.now() + USAGE_LIMIT_FALLBACK_MS);
  ctx.usageLimitedUntil[harness] = until;
  ctx.logger.warn({ harness, until: until.toISOString() }, 'usage limit reached; runs on this harness wait');
  // Docs/decisions/0076: kept across a restart.
  if (ctx.db)
    void saveLimit({ db: ctx.db }, harness, until).catch((err) =>
      ctx.logger.warn({ err: String(err), harness }, 'usage limit not stored'),
    );
}

/** Why a role cannot run on this host, or null (decision 0020): a container role needs a container runtime. */
export function roleUnavailable(
  ctx: Pick<AppContext, 'containerRuntime' | 'env'>,
  role: { workspace: string },
): string | null {
  if (role.workspace !== 'container' || ctx.containerRuntime) return null;
  return `it runs in a container and ${ctx.env.FACTORY_CONTAINER_RUNTIME} is not installed`;
}

/**
 * Every event of an agent run in the log at info, unthrottled (docs/decisions/0032): `factory logs -f` then shows
 * what each agent is doing as it happens. The console's run log keeps its throttled copy.
 */
export function logAgentEvents(log: Logger, runId: string, next: (e: HarnessEvent) => void) {
  return (e: HarnessEvent) => {
    try {
      log.info({ run: runId, agent: e.kind, text: e.text.slice(0, 1000) }, `agent ${e.kind}`);
      next(e);
    } catch (err) {
      // An event the factory could not take never stops the agent (docs/decisions/0034).
      log.warn({ err, run: runId }, 'agent event not recorded');
    }
  };
}

/**
 * Stores one run log event for the console without waiting for it. A failed write is logged and dropped: the run,
 * its job and the process carry on (an unhandled rejection would end the process and every run in it).
 */
export function storeRunLog(ctx: AppContext, e: EventInput): void {
  appendEvent(ctx.db, e).then(
    () => ctx.notify(e.projectId),
    (err) => ctx.logger.warn({ err, run: e.runId, type: e.type }, 'run log event not stored'),
  );
}
