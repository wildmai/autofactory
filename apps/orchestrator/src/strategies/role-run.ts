import { execFileSync } from 'node:child_process';
import { appendEvent, eq, newId, runs } from '@factory/db';
import { type WorkItemRow, fenceUntrusted, newNonce } from '@factory/engine';
import { type RunResult, supervisorWriteConfigured, throttleEvents } from '@factory/harness';
import {
  type Effort,
  type ModelTier,
  currentRoleVersion,
  loadSkills,
  resolveRole,
  tierModel,
} from '@factory/registry';
import {
  type AppContext,
  type ProjectRow,
  configOf,
  logAgentEvents,
  noteUsageLimit,
  sandboxFor,
  storeRunLog,
} from '../context';
import { agentEnv } from '../jobs/work';
import { projectPath } from '../project-dir';
import { costObservationFields, refreshSpent, runCostObservation } from '../spend';
import { taskMemory } from '../task-memory';
import { assertNotLimited, throwIfLimited } from '../usage-limit';

export type RoleRunResult = {
  output: unknown | null;
  ok: boolean;
  runId: string;
  costUsd: number;
  error: string | null;
  status?: RunResult['status'];
};

/**
 * Runs a role once outside a task: supervisor modes, the Jev fallback and analyst clarify runs. The run is
 * read-only (control roles always are) in the project's clone, recorded in `runs` and counted in spend.
 * With no work item (docs/decisions/0060: the liaison answering about the project), nothing is recorded in `runs`:
 * a `conversation.run` event carries the cost into the day's spend, as role test runs do.
 */
export async function runRole(
  ctx: AppContext,
  a: {
    project: ProjectRow;
    item: WorkItemRow | null;
    roleId: string;
    /** Task whose stop command should cancel this control run. The run remains separate from task attempts. */
    ownerTaskId?: string;
    kind: 'supervisor' | 'jev_fallback' | 'worker';
    schema: object;
    prompt: string;
    label: string;
    /** Operation-specific entry and exit rules supplement the configured role. */
    instructions?: string;
    /** Independent evidence checks do not inherit the producing agent's task context. */
    memoryContext?: boolean;
    /** Task decisions read the candidate worktree; other control runs use the project's repository checkout. */
    cwd?: string;
    /**
     * Docs/decisions/0066: what a control run may do beyond its briefing. `judge` (a decision, a triage, a judgment
     * the supervisor answers for Jev) reads files only; `plan` reads and searches files but runs no commands and
     * starts no subagents. `briefing` uses only the supplied evidence and gives the run no tools.
     */
    scope?: 'judge' | 'plan' | 'briefing';
    /** Docs/decisions/0071: this run's tier and effort, when lighter than the role's (see RUN_PROFILES). */
    profile?: RunProfile;
  },
): Promise<RoleRunResult> {
  const config = configOf(a.project);
  const row = await currentRoleVersion(ctx.db, a.roleId);
  if (!row) throw new Error(`role ${a.roleId} has no published version`);
  const ws = await ctx.workspace(a.project);
  await ws.ensureRepo();
  const role = resolveRole(row, {
    skills: loadSkills(ctx.registry.configDir, ws.repoDir),
    mcp: ctx.registry.mcp,
    defaultModel: tierModel(config),
    ...(a.profile ? { profile: a.profile } : {}),
  });
  if (a.instructions) role.prompt = `${role.prompt}\n\n# Current operation\n${a.instructions}`;
  const writable = a.scope !== 'briefing' && supervisorWriteConfigured(role);
  const nativePlan =
    a.scope === 'plan' && role.id === 'supervisor' && role.harness === 'claude_code' && !writable;
  if (nativePlan)
    role.prompt +=
      '\n\nDuring this planning run, you may write and edit the native Claude Code plan file when the published tool rules permit it. Assign project file changes to tasks and return the Factory plan as structured output.';
  const runtimeRole = {
    ...role,
    group: 'control' as const,
    permissions: writable
      ? role.permissions
      : { claude: { permission_mode: 'plan' as const }, codex: { sandbox: 'read-only' as const } },
    tools: a.scope && a.scope !== 'briefing' ? scopedTools(role.tools, a.scope) : role.tools,
  };
  const itemId = a.item?.id ?? null;
  // ADR 0108: retain the references and observed spend for logs only.
  const cost = await runCostObservation(ctx.db, {
    roleId: a.roleId,
    roleCapUsd: role.budget.max_cost_usd,
    workItemId: itemId,
    taskId: null,
    projectId: a.project.id,
    timeZone: config.project.timezone,
    dailyUsd: config.budgets.daily_usd,
  });
  runtimeRole.budget = {
    max_minutes: Math.min(role.budget.max_minutes, a.profile?.maxMinutes ?? Number.POSITIVE_INFINITY),
    max_cost_usd: cost.roleReferenceUsd,
  };
  // Docs/decisions/0076: no run starts while the harness's account is out of usage; the job waits for the reset.
  assertNotLimited(ctx, role.harness);
  const runId = newId();
  const source = a.cwd ?? ws.repoDir;
  if (itemId)
    await recordStart(ctx, { runId, itemId, projectId: a.project.id, kind: a.kind, role, label: a.label });
  // Docs/decisions/0032: say which CLI a run waits on, so a run that hangs shows in the log.
  const log = ctx.logger.child({ project: a.project.slug, work_item: itemId ?? undefined, job: a.kind });
  log.info(
    {
      run: runId,
      role: role.id,
      role_version: role.version,
      harness: role.harness,
      model: role.model ?? null,
      label: a.label,
      max_minutes: runtimeRole.budget.max_minutes,
      workspace_access: writable ? 'isolated-write' : nativePlan ? 'native-plan' : 'read-only',
      ...costObservationFields(cost),
    },
    'run started',
  );
  const controller = ctx.runs.register(
    runId,
    itemId ?? `project:${a.project.id}`,
    a.ownerTaskId ?? null,
    role.harness,
  );
  const publish = logAgentEvents(
    log,
    runId,
    throttleEvents((e) => {
      if (itemId)
        storeRunLog(ctx, { projectId: a.project.id, workItemId: itemId, runId, type: 'run.log', data: e });
    }),
  );
  let isolated: string | null = null;
  try {
    if (writable) {
      const ref = a.cwd
        ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim()
        : `origin/${config.project.default_branch}`;
      isolated = await ws.investigationWorktree(a.item?.externalKey ?? 'supervisor', runId.slice(-12), ref);
      runtimeRole.prompt +=
        '\n\nFor this run, the published configuration permits writing working notes with the allowed tools in the isolated checkout. Keep file edits within that checkout. Return the plan or decision as structured output. Repository deliverables must go through assigned tasks.';
    }
    const memory = itemId ? await taskMemory(ctx, { workItemId: itemId, taskId: a.ownerTaskId }) : null;
    const r = await ctx.harnesses[role.harness].run(
      {
        runId,
        projectSlug: a.project.slug,
        cwd: isolated ?? source,
        role: runtimeRole,
        supervisorWorkspace: writable ? 'isolated-write' : nativePlan ? 'native-plan' : undefined,
        prompt: [
          `Candidate working directory ${isolated ?? source}. Resolve repository-relative paths from this directory.`,
          `Invocation time limit ${runtimeRole.budget.max_minutes * 60} seconds, including the final report.`,
          a.prompt,
          ...(memory && a.memoryContext !== false
            ? [
                fenceUntrusted(
                  {
                    key: a.item!.externalKey,
                    title: 'Shared plan and execution memory',
                    body: [
                      memory.briefing,
                      ...(a.ownerTaskId && memory.checkpoint ? [memory.checkpoint] : []),
                    ].join('\n\n'),
                    comments: [],
                  },
                  newNonce(),
                ),
              ]
            : []),
        ].join('\n\n'),
        memoryDir: memory?.directory,
        reportScope: a.instructions,
        outputSchema: a.schema,
        timeoutMs: runtimeRole.budget.max_minutes * 60_000,
        briefingOnly: a.scope === 'briefing',
        env: agentEnv(ctx, config),
        ...(writable ? { container: sandboxFor(ctx.env, config, runtimeRole) } : {}),
      },
      publish,
      controller.signal,
    );
    noteUsageLimit(ctx, role.harness, r);
    log.info(
      { run: runId, status: r.status, error: r.error ?? undefined, cost_usd: r.usage.costUsd },
      'run finished',
    );
    if (itemId) await recordEnd(ctx, { runId, itemId, projectId: a.project.id, label: a.label, r });
    else
      await appendEvent(ctx.db, {
        projectId: a.project.id,
        type: 'conversation.run',
        data: {
          role: role.id,
          label: a.label,
          status: r.status,
          cost_usd: r.usage.costUsd,
          error: r.error ?? null,
        },
      });
    ctx.notify();
    // A run the limit ended is not a failure of the work it was for: that work waits for the reset.
    if (r.status !== 'invalid_output') throwIfLimited(ctx, role.harness, r);
    return {
      output: r.status === 'succeeded' ? r.output : null,
      ok: r.status === 'succeeded',
      runId,
      costUsd: r.usage.costUsd,
      error: r.error,
      status: r.status,
    };
  } finally {
    if (isolated)
      await ws
        .removeWorktree(isolated)
        .catch((err) => log.warn({ err }, 'remove isolated supervisor worktree failed'));
    ctx.runs.release(runId);
  }
}

export type RunProfile = { tier?: ModelTier; effort?: Effort | null; maxMinutes?: number };

/**
 * Each profile bounds a single invocation. Task execution has its own time limits.
 */
export const RUN_PROFILES = {
  plan: { effort: 'medium', maxMinutes: 8 },
  decide: { effort: 'medium', maxMinutes: 5 },
  decide_answer: { effort: 'low', maxMinutes: 3 },
  triage: { tier: 'standard', effort: 'low' },
  learn: { tier: 'light', effort: 'low' },
  jev_fallback: { tier: 'standard', effort: 'low' },
  clarify: { effort: 'low' },
} as const satisfies Record<string, RunProfile>;

/** Tools a control run never gets in a scope: running commands, subagents, and (to judge) the web. */
const SCOPE_DENY: Record<'judge' | 'plan', string[]> = {
  plan: ['Bash', 'Task', 'Agent'],
  judge: ['Bash', 'Task', 'Agent', 'WebFetch', 'WebSearch'],
};

/**
 * Docs/decisions/0066: a role's tool rules narrowed to a scope. A denied tool leaves the allow list, rules scoped to
 * it included (`Bash(gh issue view:*)`), and joins the deny list.
 */
export function scopedTools(
  tools: { allow: string[]; deny: string[] },
  scope: 'judge' | 'plan',
): { allow: string[]; deny: string[] } {
  const deny = SCOPE_DENY[scope];
  return {
    allow: tools.allow.filter((r) => !deny.includes(r.trim().replace(/\(.*$/s, ''))),
    deny: [...new Set([...tools.deny, ...deny])],
  };
}

async function recordStart(
  ctx: AppContext,
  a: {
    runId: string;
    itemId: string;
    projectId: string;
    kind: 'supervisor' | 'jev_fallback' | 'worker';
    role: { id: string; version: number; harness: 'claude_code' | 'codex' };
    label: string;
  },
): Promise<void> {
  const { runId, role } = a;
  await ctx.db.insert(runs).values({
    id: runId,
    workItemId: a.itemId,
    kind: a.kind,
    roleId: role.id,
    roleVersion: role.version,
    harness: role.harness,
    harnessVersion: ctx.harnessVersions[role.harness] ?? 'unknown',
    argv: [],
    status: 'running',
    startedAt: new Date(),
  });
  await appendEvent(ctx.db, {
    projectId: a.projectId,
    workItemId: a.itemId,
    runId,
    type: 'run.started',
    data: { role: role.id, kind: a.kind, label: a.label },
  });
}

async function recordEnd(
  ctx: AppContext,
  a: {
    runId: string;
    itemId: string;
    projectId: string;
    label: string;
    r: Awaited<ReturnType<AppContext['harnesses']['claude_code']['run']>>;
  },
): Promise<void> {
  const { r, runId } = a;
  await ctx.db
    .update(runs)
    .set({
      status: r.error === 'cancelled' ? 'cancelled' : r.status,
      exitCode: r.exitCode,
      sessionId: r.sessionId,
      endedAt: new Date(),
      usage: {
        input_tokens: r.usage.inputTokens,
        output_tokens: r.usage.outputTokens,
        cost_usd: r.usage.costUsd,
        cost_source: r.usage.costSource,
        cost_known: r.usage.costKnown,
        ...(r.usage.incomplete ? { incomplete: true } : {}),
        ...(r.usage.sessionCostUsd !== undefined ? { session_cost_usd: r.usage.sessionCostUsd } : {}),
      },
      transcriptPath: r.transcriptPath,
      argv: r.argv,
      output: r.output as object | null,
      outputValid: r.status === 'succeeded',
      error: r.error ?? (r.validationErrors.length ? r.validationErrors.join('; ') : null),
    })
    .where(eq(runs.id, runId));
  await refreshSpent(ctx.db, a.itemId);
  await appendEvent(ctx.db, {
    projectId: a.projectId,
    workItemId: a.itemId,
    runId,
    type: 'run.finished',
    data: {
      status: r.status,
      cost_usd: r.usage.costUsd,
      label: a.label,
      permission_denials: r.permissionDenials ?? [],
      refusals: r.toolRefusals ?? [],
      wrap_up: r.wrapUp ?? null,
    },
  });
}
