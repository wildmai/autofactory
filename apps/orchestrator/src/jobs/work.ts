import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type CheckOutcome,
  allRequiredOk,
  commandChecks,
  isRetiredCheck,
  isSkippedCheck,
  pathViolations,
  runChecks,
  tail,
} from '@factory/checks';
import { type Review, type WorkReport, getSchema, validateAgainst } from '@factory/contracts';
import {
  type Db,
  and,
  appendEvent,
  asc,
  checks,
  decisions,
  desc,
  eq,
  inArray,
  lte,
  newId,
  runs,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import {
  type ActInput,
  FIRST_OUTPUT_MISSING,
  type Handoff,
  type SectionHashes,
  type TaskRow,
  type WorkItemRow,
  type WorkerBriefingInput,
  applyRecovery,
  contractDocumentPath,
  decideAct,
  decideHumanApproval,
  fenceUntrusted,
  isRetiredCriterion,
  newNonce,
  providerBudgetRefused,
  renderBriefing,
  reproduceTaskKeys,
  sectionHashes,
  specDocumentPath,
  waitsForPerson,
  workerBriefing,
} from '@factory/engine';
import {
  type HarnessEvent,
  type HarnessKind,
  type ToolRefusal,
  codexCommands,
  isUnrestricted,
  namedEnv,
  refusalText,
  roleDenies,
  secretValues,
  throttleEvents,
} from '@factory/harness';
import {
  type FactoryConfig,
  currentRoleVersion,
  getRoleVersion,
  parseRoleSpec,
  resolveRole,
  thresholdsFor,
  tierModel,
} from '@factory/registry';
import { changedFiles, diffExcerpt, diffStat, integrationBranch } from '@factory/workspace';
import { continuationOf, holdForApproval } from '../approvals';
import { checkCacheFor } from '../check-cache';
import {
  type AppContext,
  configOf,
  loadProject,
  logAgentEvents,
  noteUsageLimit,
  sandboxFor,
  storeRunLog,
} from '../context';
import { peopleComments } from '../conversation';
import { latestRun } from '../effects';
import { checkEnv } from '../env';
import { activePreferences } from '../preferences';
import { projectPath } from '../project-dir';
import { projectMap } from '../project-map';
import { costObservationFields, refreshSpent, runCostObservation, sessionCostBefore } from '../spend';
import { taskEvidence } from '../task-evidence';
import { markResumed, waitOf, waitOnTimer, wakeNote } from '../timers';
import { checkerOn } from './checker';
import { observedActions, observedText } from './command-evidence';
import { CONTRACT_ALIGNMENT, checkContractAlignment, contractGate } from './contract-alignment';
import { findingsFor, markFixed, needsBranchSync, recheckFor, recordFindings, unrouteRun } from './findings';
import { type FactoryCriterion, runTaskTodos, taskTodoCheck } from './task-todos';

async function loadTask(db: Db, taskId: string): Promise<{ task: TaskRow; item: WorkItemRow }> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error(`task ${taskId} not found`);
  const [item] = await db.select().from(workItems).where(eq(workItems.id, task.workItemId));
  return { task, item: item! };
}

function designDocsOnly(task: TaskRow): boolean {
  return (
    task.allowedPaths.length > 0 &&
    ((task.roleId === 'analyst' && task.allowedPaths.every(specDocumentPath)) ||
      (task.roleId === 'architect' && task.allowedPaths.every(contractDocumentPath)))
  );
}

/**
 * Environment passed to agent processes: harness credentials and the host variables the project names
 * (docs/decisions/0035), never tracker or Jev tokens (section 14).
 */
export function agentEnv(ctx: AppContext, config: FactoryConfig): Record<string, string> {
  const env: Record<string, string> = namedEnv(config.harnesses.env_passthrough);
  if (ctx.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = ctx.env.ANTHROPIC_API_KEY;
  if (ctx.env.CODEX_API_KEY) env.CODEX_API_KEY = ctx.env.CODEX_API_KEY;
  if (ctx.env.FACTORY_FAKE_HARNESS) {
    for (const [k, v] of Object.entries(process.env))
      if (k.startsWith('FAKE_') && v !== undefined) env[k] = v;
  }
  return env;
}

/** Docs/decisions/0044: the reproduce tasks of the task's plan, when the work item is a bug. */
async function reproduceKeys(ctx: AppContext, task: TaskRow, item: WorkItemRow): Promise<Set<string>> {
  if (item.kind !== 'bug') return new Set();
  const rows = await ctx.db
    .select({ key: tasks.key, role: tasks.roleId, depends_on: tasks.dependsOn })
    .from(tasks)
    .where(eq(tasks.planId, task.planId));
  return reproduceTaskKeys(item.kind, rows);
}

/** Feedback belongs to the latest checked attempt, including retries within the same cycle. */
export async function reworkFeedback(ctx: AppContext, task: TaskRow, item: WorkItemRow) {
  const history = await ctx.db
    .select()
    .from(checks)
    .where(and(eq(checks.taskId, task.id), lte(checks.cycle, task.cycle)))
    .orderBy(desc(checks.createdAt), desc(checks.id));
  const latest = history[0];
  if (!latest) return null;
  const attempt = await ctx.db.execute<{ started_at: string }>(sql`
    select started_at from runs where task_id = ${task.id} and cycle = ${latest.cycle}
      and started_at <= ${latest.createdAt} order by started_at desc limit 1`);
  const since = new Date(attempt.rows[0]?.started_at ?? 0);
  const failed = history.filter((c) => c.cycle === latest.cycle && c.createdAt >= since && !c.ok);
  const [decision] = await ctx.db
    .select()
    .from(decisions)
    .where(eq(decisions.taskId, task.id))
    .orderBy(desc(decisions.createdAt))
    .limit(1);
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const acceptance = await ctx.judgments.acceptanceFor(project, item, task, latest.cycle);
  // Docs/decisions/0066: a failure of a check the project no longer runs is not this round's to fix.
  const running = new Set<string>([
    'forbidden_paths',
    'role_rules',
    'task_todos',
    CONTRACT_ALIGNMENT,
    ...commandChecks(config.checks).map((c) => c.name),
  ]);
  const changes = decision ? await changesSince(ctx.db, project.id, task.roleId, decision.createdAt) : [];
  const { auto } = thresholdsFor(configOf(project), 'check.acceptance');
  const denied = await deniedTools(ctx.db, task.id, latest.cycle);
  const conflicts =
    decision?.ruleId === 'merge_conflict'
      ? decision.reason.replace(/^Merge conflict in /, '').split(', ')
      : [];
  // Docs/decisions/0028: after F1 the last cycle did not fail; its failed checks were the owners' problem.
  const recheck = decision?.ruleId === 'F1' ? await recheckFor(ctx.db, task) : null;
  return {
    findings: await findingsFor(ctx.db, task),
    recheck,
    failedChecks: (recheck
      ? []
      : failed.filter((c) => !isRetiredCheck(c.name) && !isSkippedCheck(c) && running.has(c.name))
    ).map((c) => ({
      name: c.name,
      summary: c.summary,
      logTail: JSON.stringify(
        (c.detail as { findings?: unknown; tail?: unknown } | null)?.findings ??
          (c.detail as { tail?: unknown } | null)?.tail ??
          '',
        null,
        2,
      ),
    })),
    lowAcceptance: recheck ? [] : acceptance.filter((a) => a.p < auto),
    supervisorNote: decision?.decidedBy === 'supervisor' ? decision.reason : null,
    mergeConflicts: conflicts,
    deniedTools: denied,
    changes,
  };
}

/**
 * Docs/decisions/0066: what changed in the factory's configuration since a decision: the project's settings, and the
 * role's published version and allowed tools. A round after such a change works to the current settings.
 */
export async function changesSince(
  db: Db,
  projectId: string,
  roleId: string,
  since: Date,
): Promise<string[]> {
  const r = await db.execute<{ type: string; data: Record<string, unknown>; created_at: string }>(sql`
    select type, data, created_at from events
    where project_id = ${projectId} and created_at > ${since.toISOString()}
      and (type = 'project.settings' or (type in ('role.published', 'role.tool_allowed') and data->>'role' = ${roleId}))
    order by id`);
  const out = new Set<string>();
  for (const e of r.rows) {
    if (e.type === 'project.settings')
      out.add("The project's settings were changed (checks, budgets, policies).");
    else if (e.type === 'role.published')
      out.add(
        `A new version (v${String(e.data.version ?? '?')}) of your role was published: its tools and limits apply now.`,
      );
    else out.add(`A person allowed ${String(e.data.rule ?? 'a tool')} for your role.`);
  }
  return [...out];
}

/**
 * Tool calls refused in a task's latest run of a cycle, from its run.finished event (docs/decisions/0023), less the
 * ones a person allowed from the console since (docs/decisions/0037).
 */
async function deniedTools(db: Db, taskId: string, cycle: number): Promise<string[]> {
  const r = await db.execute<{ denied: string[] | null; refusals: ToolRefusal[] | null }>(sql`
    select e.data->'permission_denials' as denied,
      case when e.data ? 'refusals' then coalesce((
        select jsonb_agg(x) from jsonb_array_elements(e.data->'refusals') x
        where not exists (
          select 1 from events a where a.type = 'role.tool_allowed' and a.created_at > e.created_at
            and a.data->>'role' = r.role_id and a.data->>'rule' = x->>'rule')), '[]'::jsonb) end as refusals
    from events e join runs r on r.id = e.run_id
    where e.task_id = ${taskId} and e.type = 'run.finished' and r.cycle = ${cycle}
    order by e.created_at desc limit 1`);
  const row = r.rows[0];
  // Events from before 0037 carry only the strings.
  return row?.refusals ? row.refusals.map(refusalText) : (row?.denied ?? []);
}

/**
 * Docs/decisions/0034: whatever throws around a run (git, the tracker, a role that cannot load, a database
 * hiccup) fails that run like a crash, so R2 retries it once and then escalates, and the job and the other tasks
 * carry on. If even that cannot be written, the next poll's resume pass picks the task up (0033).
 */
export async function harnessJob(ctx: AppContext, data: { taskId: string; cycle: number }): Promise<void> {
  try {
    await runHarnessJob(ctx, data);
  } catch (err) {
    const error = `job_failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 500)}`;
    ctx.logger.error(
      { err, task: data.taskId, cycle: data.cycle },
      'harness job failed; the run counts as crashed',
    );
    const { task } = await loadTask(ctx.db, data.taskId);
    if (task.state !== 'running' || task.cycle !== data.cycle) return;
    await ctx.db
      .update(runs)
      .set({ status: 'failed', error, endedAt: new Date() })
      .where(and(eq(runs.taskId, task.id), eq(runs.status, 'running')));
    await ctx.engine.task(task.id, { type: 'run.failed', error });
  }
}

async function runHarnessJob(ctx: AppContext, data: { taskId: string; cycle: number }): Promise<void> {
  const { task, item } = await loadTask(ctx.db, data.taskId);
  if (item.state !== 'in_progress' || task.state !== 'running' || task.cycle !== data.cycle) return;
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const log = ctx.logger.child({ project: project.slug, work_item: item.id, task: task.id, job: 'harness' });
  if (await resumeContractChecks(ctx, project, item, task)) return;

  const ws = await ctx.workspace(project);
  const { path, branch } = await ws.ensureTaskWorktree(item.externalKey, task.key);
  // Docs/decisions/0131: the environment an earlier task of this item prepared, so this one does not install it again.
  const carried = await ws.carryEnvironment(ws.integrationCheckoutPath(item.externalKey), path, 'copy');
  if (carried.length) log.info({ carried }, 'prepared environment carried into the task worktree');
  await ctx.db.update(tasks).set({ worktreePath: path, branch }).where(eq(tasks.id, task.id));
  // Docs/decisions/0028: a reopened owner or a rechecking reporter works on top of everything accepted since.
  if (await needsBranchSync(ctx.db, task)) {
    const synced = await ws.syncTaskBranch(path, item.externalKey);
    if (!synced.ok)
      log.warn({ conflicts: synced.conflicts }, 'task branch not synced; the merge on accept resolves it');
  }

  const roleRow = await getRoleVersion(ctx.db, task.roleId, task.roleVersion);
  if (!roleRow) throw new Error(`role ${task.roleId} v${task.roleVersion} missing`);
  const pinned = resolveRole(roleRow, {
    configDir: ctx.registry.configDir,
    repoDir: ws.repoDir,
    harness: task.harness,
    defaultModel: tierModel(config),
  });
  // Docs/decisions/0030: the task keeps its pinned prompt and skills, but a run's limits are the current published
  // ones; monetary values are observations only. Its tool rules are the current ones
  // too, so a tool a person allows from the console applies to the next run (docs/decisions/0037).
  const current = await currentRoleVersion(ctx.db, task.roleId);
  const currentSpec = current ? parseRoleSpec(current.spec) : null;
  const limits = currentSpec?.budget ?? pinned.budget;
  const cost = await runCostObservation(ctx.db, {
    roleId: task.roleId,
    roleCapUsd: limits.max_cost_usd,
    workItemId: item.id,
    taskId: task.id,
    projectId: project.id,
    timeZone: config.project.timezone,
    dailyUsd: config.budgets.daily_usd,
  });
  const role = {
    ...pinned,
    tools: currentSpec?.tools ?? pinned.tools,
    budget: { ...limits, max_cost_usd: cost.roleReferenceUsd },
    ...(item.kind === 'question'
      ? {
          prompt:
            'Investigate the issue without changing the repository. Once you have the evidence needed to answer, return the completed work report as JSON. Put the answer in its summary for the issue comment. Do not create a plan file or a report file.',
          permissions: {
            claude: { permission_mode: 'plan' as const },
            codex: { sandbox: 'read-only' as const },
          },
        }
      : {}),
  };

  const deps = task.dependsOn.length
    ? await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.planId, task.planId), inArray(tasks.key, task.dependsOn)))
    : [];
  const dependencies: Handoff[] = [];
  for (const d of deps) dependencies.push(await handoffOf(ctx, d));
  const plan = (
    await ctx.db.execute<{
      body: { summary?: string; assumptions?: string[]; tasks: Array<{ key: string; goal: string }> };
    }>(sql`select body from plans where id = ${task.planId}`)
  ).rows[0];
  // Docs/decisions/0066: the shared objective and who owns what.
  const goal = plan?.body.tasks.find((t) => t.key === task.key)?.goal ?? task.title;
  const reproducers = await reproduceKeys(ctx, task, item);
  const tracker = await ctx.trackers.forProject(project.id, item.provider as 'github' | 'linear');
  const comments = tracker
    ? ((await tracker.getIssue(item.externalId).catch(() => null))?.comments ?? [])
    : [];
  // Review, answer and design documents are verified without running application checks.
  const projectChecks =
    item.kind === 'question' || role.outputSchema === 'review' || designDocsOnly(task)
      ? []
      : commandChecks(config.checks);
  const briefingInput: WorkerBriefingInput = {
    task: {
      key: task.key,
      title: task.title,
      goal,
      cycle: task.cycle,
      criteria: task.acceptance as Array<{ id: string; text: string }>,
      allowedPaths: item.kind === 'question' ? [] : task.allowedPaths,
    },
    workItemKey: item.externalKey,
    forbiddenPaths: config.policies.forbidden_paths,
    checks: projectChecks,
    dependencies,
    team: null,
    project: projectMap(path),
    bug: reproducers.size
      ? { reproduce: reproducers.has(task.key), fixes: task.dependsOn.filter((k) => reproducers.has(k)) }
      : null,
    rework: await reworkFeedback(ctx, task, item),
    preferences: await activePreferences(ctx.db, item.projectId),
    issue: {
      key: item.externalKey,
      title: item.title,
      body: item.body,
      comments: await peopleComments(ctx.db, item.id, comments),
    },
    evidence: await taskEvidence(ctx, project, item, task),
  };
  const briefing = workerBriefing(briefingInput);
  // A deferred call resumes the authorized session; ordinary work receives the current assignment.
  const held = task.sessionId ? await briefingOf(ctx.db, task.id, task.sessionId) : null;
  // Docs/decisions/0080: after a person decided a held call, the session goes on from that call: no prompt, the
  // decisions for the approval hook, and the briefing the session already holds.
  const approvals = await continuationOf(ctx.db, task);
  // Docs/decisions/0083: after a wait, the run is told it is over, what it was for, and how many waits are left.
  const woke = approvals ? null : await wakeNote(ctx.db, task);
  const fullBriefing = renderBriefing(briefing);
  const prompt = approvals ? '' : woke ? `${woke}\n\n${fullBriefing}` : fullBriefing;
  const timeoutMs = Math.min(role.budget.max_minutes, config.budgets.task_wall_clock_minutes) * 60_000;
  const expectsFiles =
    item.kind !== 'question' && role.outputSchema === 'work_report' && task.allowedPaths.length > 0;
  const guidance: string[] = [];
  if (expectsFiles && task.harness === 'claude_code') {
    guidance.push(
      'Use the Read tool on an existing file before you use Write or Edit on it. Keep temporary probes in $TMPDIR.',
    );
  }

  const runId = newId();
  await ctx.db.insert(runs).values({
    id: runId,
    workItemId: item.id,
    taskId: task.id,
    kind: role.outputSchema === 'review' ? 'reviewer' : 'worker',
    roleId: task.roleId,
    roleVersion: task.roleVersion,
    harness: task.harness,
    harnessVersion: ctx.harnessVersions[task.harness] ?? 'unknown',
    cycle: task.cycle,
    argv: [],
    status: 'running',
    sessionId: task.sessionId,
    startedAt: new Date(),
  });
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    taskId: task.id,
    runId,
    type: 'run.started',
    data: {
      key: task.key,
      cycle: task.cycle,
      harness: task.harness,
      role: task.roleId,
      ...(approvals
        ? { briefing: held, continues: 'approval' }
        : {
            briefing: sectionHashes(briefing),
            evidence: briefingInput.evidence,
            ...(woke ? { continues: 'timer' } : {}),
          }),
    },
  });
  ctx.notify();

  log.info(
    {
      run: runId,
      key: task.key,
      role: task.roleId,
      role_version: current?.version ?? null,
      harness: task.harness,
      model: role.model ?? null,
      cycle: task.cycle,
      max_minutes: role.budget.max_minutes,
      ...costObservationFields(cost),
    },
    'run started',
  );
  const controller = ctx.runs.register(runId, item.id, task.id, task.harness as HarnessKind);
  const publish = logAgentEvents(
    log,
    runId,
    throttleEvents((e: HarnessEvent) => {
      storeRunLog(ctx, {
        projectId: project.id,
        workItemId: item.id,
        taskId: task.id,
        runId,
        type: 'run.log',
        data: e,
      });
    }),
  );
  let result: Awaited<ReturnType<typeof runTaskTodos>>;
  try {
    result = await runTaskTodos(
      ctx,
      task,
      item,
      project,
      {
        runId,
        projectSlug: project.slug,
        cwd: path,
        // Docs/decisions/0086: the rules that held the decided calls stay on, whatever the role says now.
        role: approvals
          ? {
              ...role,
              tools: { ...role.tools, ask: [...new Set([...(role.tools.ask ?? []), ...approvals.rules])] },
            }
          : role,
        prompt: prompt && guidance.length ? `${prompt}\n\n${guidance.join('\n')}` : prompt,
        outputSchema: getSchema(role.outputSchema),
        resumeSessionId: task.sessionId ?? undefined,
        resumeSessionCostUsd: await sessionCostBefore(ctx.db, task.sessionId),
        timeoutMs,
        env: agentEnv(ctx, config),
        checkCommands: projectChecks.map((c) => c.command),
        fullTestCommand: projectChecks.find((c) => c.name === 'test')?.command,
        container: sandboxFor(ctx.env, config, role),
        // Docs/decisions/0080: a task can wait for a person, so a call the role's ask rules match holds it.
        canDefer: true,
        ...(approvals ? { approvals: approvals.decisions } : {}),
      },
      publish,
      controller.signal,
      (step) => {
        const relevantPath = (file: string) =>
          !step.allowed_paths.length || !pathViolations([file], step.allowed_paths, []).length;
        const findings = briefingInput.rework?.findings?.flatMap((group) => {
          const items = group.items.filter((finding) => relevantPath(finding.file));
          return items.length
            ? [
                {
                  ...group,
                  items,
                  failedChecks: group.failedChecks
                    .filter((c) => c.name !== 'task_todos')
                    .map((c) => ({ ...c, logTail: c.logTail.slice(-1600) })),
                },
              ]
            : [];
        });
        const scoped = workerBriefing({
          ...briefingInput,
          team: null,
          project: null,
          rework: {
            findings,
            recheck: briefingInput.rework?.recheck,
            failedChecks: [],
            lowAcceptance: [],
            supervisorNote: briefingInput.rework?.supervisorNote ?? null,
            deniedTools: briefingInput.rework?.deniedTools,
          },
          dependencies: dependencies.map((d) => ({
            key: d.key,
            title: d.title,
            summary: d.summary.slice(0, 300),
            files: d.files
              ?.filter((file) => relevantPath(file) || contractDocumentPath(file) || specDocumentPath(file))
              .slice(0, 12),
          })),
          issue: { ...briefingInput.issue, comments: [] },
          task: {
            ...briefingInput.task,
            goal: step.goal,
            title: step.title,
            criteria: step.acceptance,
            allowedPaths: step.allowed_paths,
          },
          checks: step.acceptance.some((criterion) => criterion.verify === 'test') ? projectChecks : [],
        });
        return [
          woke,
          renderBriefing({
            ...scoped,
            sections: scoped.sections.filter((section) => !['how', 'goal', 'output'].includes(section.name)),
          }),
          'Work only in this candidate and the run scratch directory ($TMPDIR). For a retry, resolve any leftover scratch files from your own attempts first. Preserve other changes. Use the prior evidence and verify only facts still missing or affected by candidate changes.',
        ]
          .filter(Boolean)
          .join('\n\n');
      },
    );
  } finally {
    ctx.runs.release(runId);
  }
  // The note was delivered once the run ran; a run that died on the way gets it again (docs/decisions/0086).
  if (woke) await markResumed(ctx.db, task);
  noteUsageLimit(ctx, task.harness as HarnessKind, result);

  const cancelled = result.error === 'cancelled';
  const outputValid = result.status === 'succeeded';
  if (result.firstOutputMissing && !cancelled && !result.usageLimit && !providerBudgetRefused(result.error)) {
    result = { ...result, status: 'failed', error: FIRST_OUTPUT_MISSING };
  }
  await ctx.db
    .update(runs)
    .set({
      status: cancelled ? 'cancelled' : result.status,
      exitCode: result.exitCode,
      sessionId: result.sessionId,
      endedAt: new Date(),
      usage: {
        input_tokens: result.usage.inputTokens,
        output_tokens: result.usage.outputTokens,
        cost_usd: result.usage.costUsd,
        cost_source: result.usage.costSource,
        cost_known: result.usage.costKnown,
        ...(result.usage.incomplete ? { incomplete: true } : {}),
        ...(result.usage.incomplete ? { incomplete: true } : {}),
        ...(result.usage.sessionCostUsd !== undefined
          ? { session_cost_usd: result.usage.sessionCostUsd }
          : {}),
      },
      transcriptPath: result.transcriptPath,
      argv: result.argv,
      output: result.output as object | null,
      outputValid,
      error: result.error ?? (result.validationErrors.length ? result.validationErrors.join('; ') : null),
    })
    .where(eq(runs.id, runId));
  if (result.status === 'succeeded')
    await ws.commitAll(path, `factory: ${task.key} cycle ${task.cycle} (${item.externalKey})`);
  if (result.sessionId)
    await ctx.db.update(tasks).set({ sessionId: result.sessionId }).where(eq(tasks.id, task.id));
  await refreshSpent(ctx.db, item.id);
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    taskId: task.id,
    runId,
    type: 'run.finished',
    data: {
      status: result.status,
      cost_usd: result.usage.costUsd,
      error: result.error,
      permission_denials: result.permissionDenials ?? [],
      refusals: result.toolRefusals ?? [],
      wrap_up: result.wrapUp ?? null,
    },
  });
  log.info(
    { run: runId, status: result.status, error: result.error ?? undefined, cost_usd: result.usage.costUsd },
    'run finished',
  );
  if (result.permissionDenials?.length)
    log.warn({ run: runId, denied: result.permissionDenials }, 'tool calls were refused');
  if (result.wrapUp)
    log.info({ run: runId, reason: result.wrapUp }, 'work turn ended; wrap-up turn asked for the report');

  // Docs/decisions/0080: a call waits for a person; the task is held until someone allows or denies it.
  if (result.status === 'deferred' && result.deferred && result.sessionId) {
    log.info({ run: runId, tool: result.deferred.tool }, 'a call waits for approval; the task is held');
    await holdForApproval(ctx, {
      task,
      item,
      runId,
      sessionId: result.sessionId,
      call: result.deferred,
      ask: role.tools.ask ?? [],
    });
    ctx.notify();
    return;
  }

  // Docs/decisions/0083: blocked on something time will settle; the task waits, if it may wait again.
  const wait = result.status === 'succeeded' ? waitOf(result.output) : null;
  if (
    wait &&
    (await waitOnTimer(ctx, { task, item, runId, sessionId: result.sessionId ?? task.sessionId, wait }))
  ) {
    log.info({ run: runId, minutes: wait.minutes, reason: wait.reason }, 'the task waits on a timer');
    ctx.notify();
    return;
  }

  const event =
    result.status === 'succeeded'
      ? ({ type: 'run.succeeded' } as const)
      : ({
          type:
            result.status === 'timeout'
              ? 'run.timeout'
              : result.status === 'invalid_output'
                ? 'run.invalid_output'
                : 'run.failed',
          error: result.error ?? 'failed',
        } as const);
  await ctx.engine.task(task.id, event, { data: { run_id: runId } });
  ctx.notify();
}

/** Retry an interrupted review of an unchanged, already successful candidate without another worker. */
async function resumeContractChecks(
  ctx: AppContext,
  project: Awaited<ReturnType<typeof loadProject>>['project'],
  item: WorkItemRow,
  task: TaskRow,
): Promise<boolean> {
  if (!task.worktreePath || !(await contractGate(ctx, project, item, task))) return false;
  const source = await latestRun(ctx, task.id);
  if (
    !source ||
    source.status !== 'succeeded' ||
    source.cycle !== task.cycle ||
    source.roleVersion !== task.roleVersion ||
    source.harness !== task.harness ||
    !validateAgainst(getSchema(source.kind === 'reviewer' ? 'review' : 'work_report'), source.output).ok
  )
    return false;
  const ledger = await ctx.db
    .select()
    .from(checks)
    .where(and(eq(checks.taskId, task.id), eq(checks.cycle, task.cycle)))
    .orderBy(asc(checks.createdAt));
  const current = new Map(
    ledger.filter((check) => check.createdAt >= source.startedAt!).map((check) => [check.name, check]),
  );
  const alignment = current.get(CONTRACT_ALIGNMENT);
  const detail = alignment?.detail as { status?: string; head?: string } | undefined;
  if (
    !alignment ||
    alignment.ok ||
    detail?.status !== 'unavailable' ||
    [...current.values()].some(
      (check) =>
        check.name !== CONTRACT_ALIGNMENT &&
        !check.ok &&
        (check.detail as { required?: boolean } | null)?.required !== false &&
        !isRetiredCheck(check.name),
    )
  )
    return false;
  const git = promisify(execFile);
  const head = (await git('git', ['rev-parse', 'HEAD'], { cwd: task.worktreePath })).stdout.trim();
  if (
    head !== detail.head ||
    (await git('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: task.worktreePath })).stdout
  )
    return false;
  const runId = newId();
  const now = new Date();
  await withTx(ctx.database.pool, async (tx) => {
    await tx.db.insert(runs).values({
      id: runId,
      workItemId: item.id,
      taskId: task.id,
      kind: source.kind,
      roleId: source.roleId,
      roleVersion: source.roleVersion,
      harness: source.harness,
      harnessVersion: source.harnessVersion,
      cycle: task.cycle,
      status: 'succeeded',
      startedAt: now,
      endedAt: now,
      argv: [],
      exitCode: source.exitCode,
      output: source.output,
      outputValid: true,
      transcriptPath: source.transcriptPath,
      usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0, cost_source: 'reported' },
    });
    await appendEvent(tx.db, {
      projectId: project.id,
      workItemId: item.id,
      taskId: task.id,
      runId,
      type: 'run.reused',
      data: {
        sourceRunId: source.id,
        head,
        reason: 'Retry unavailable contract review on the unchanged candidate.',
      },
    });
    await ctx.engine.task(
      task.id,
      { type: 'run.succeeded' },
      { tx, data: { run_id: runId, source_run_id: source.id } },
    );
  });
  ctx.notify();
  return true;
}

export async function checksJob(ctx: AppContext, data: { taskId: string; cycle: number }): Promise<void> {
  const { task, item } = await loadTask(ctx.db, data.taskId);
  if (item.state !== 'in_progress' || task.state !== 'checking' || task.cycle !== data.cycle) return;
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const run = await latestRun(ctx, task.id);
  const role = await getRoleVersion(ctx.db, task.roleId, task.roleVersion);
  const spec = role ? parseRoleSpec(role.spec) : null;
  const readOnly = item.kind === 'question' || spec?.output_schema === 'review';
  const gate = await contractGate(ctx, project, item, task);
  const docsOnly = designDocsOnly(task);
  // Codex cannot enforce the role's tool denies while it runs; they are checked here (decision 0025), against the
  // rules the run had: the current published ones (docs/decisions/0037).
  const now = await currentRoleVersion(ctx.db, task.roleId);
  const denyRules = (now ? parseRoleSpec(now.spec) : spec)?.tools.deny ?? [];
  const transcript = run?.transcriptPath && existsSync(run.transcriptPath) ? run.transcriptPath : null;
  // An unrestricted role (docs/decisions/0062) had no rules to break.
  const roleRules =
    task.harness === 'codex' && spec && !isUnrestricted(spec, 'codex')
      ? {
          denies: roleDenies(denyRules),
          commands: transcript ? codexCommands(readFileSync(transcript, 'utf8')) : [],
        }
      : undefined;

  // Docs/decisions/0044: a bug's reproduce task writes a test that must fail, so its test check is not required, and
  // (0074) its failure does not stop the checks after it.
  const reproduces = (await reproduceKeys(ctx, task, item)).has(task.key);
  // Docs/decisions/0077: a stop or kill of the task ends its checks too.
  const controller = ctx.runs.register(`checks:${task.id}`, item.id, task.id);
  const candidate = await headCommit(task.worktreePath!);
  const outcomes = await runChecks({
    signal: controller.signal,
    cache: checkCacheFor(ctx.db, project.id),
    env: checkEnv(config),
    onTestScope: async (selection) => {
      await appendEvent(ctx.db, {
        projectId: project.id,
        workItemId: item.id,
        taskId: task.id,
        runId: run?.id,
        type: 'task.test.scope',
        data: { cycle: task.cycle, ...selection },
      });
    },
    ...(reproduces ? { optional: ['test'] } : {}),
    cwd: task.worktreePath!,
    baseRef: integrationBranch(item.externalKey),
    config:
      readOnly || docsOnly
        ? { ...config.checks, build: null, test: null, lint: null, typecheck: null, custom: [] }
        : config.checks,
    allowedPaths: readOnly ? ['__read_only__'] : task.allowedPaths,
    forbiddenPaths: config.policies.forbidden_paths,
    roleRules,
    logDir: projectPath(ctx, project, 'runs', run?.id ?? task.id, 'checks'),
  })
    .then(async (outcomes) => {
      if (!controller.signal.aborted && gate && allRequiredOk(outcomes))
        outcomes.push(await checkContractAlignment(ctx, project, item, task, gate));
      return outcomes;
    })
    .finally(() => ctx.runs.release(`checks:${task.id}`));
  if (controller.signal.aborted) return;
  const todoCheck = await taskTodoCheck(ctx, task);
  if (todoCheck) outcomes.push(todoCheck);
  let report = run?.output ?? null;
  if (run && report && !readOnly) {
    const [execution] = await ctx.db
      .execute<{ data: { factoryChecks?: FactoryCriterion[] } }>(sql`
      select data from events where run_id = ${run.id} and type = 'task.execution.direct'
      order by id desc limit 1
    `)
      .then((result) => result.rows);
    const assigned = execution?.data.factoryChecks ?? [];
    if (assigned.length) {
      const configured = docsOnly ? [] : commandChecks(config.checks);
      const claims = assigned.map(({ id, name, command }) => {
        const entries = configured.filter((check) => check.name === name);
        const result =
          entries.length === 1 && entries[0]?.command === command
            ? outcomes.find((check) => check.name === name && check.required && !isSkippedCheck(check))
            : undefined;
        if (!result && allRequiredOk(outcomes)) {
          outcomes.push({
            name: 'execution_evidence',
            ok: false,
            required: true,
            summary: `Factory check ${name} for ${id} was unavailable on this candidate.`,
            detail: { criterion: id },
            logPath: null,
          });
        }
        return {
          id,
          met: result?.ok === true,
          evidence: result?.summary ?? `Factory did not verify ${name}.`,
        };
      });
      const work = report as WorkReport;
      const ids = new Set(assigned.map((check) => check.id));
      report = { ...work, acceptance: [...work.acceptance.filter((claim) => !ids.has(claim.id)), ...claims] };
    }
  }
  const noCommands = !readOnly && !docsOnly && !commandChecks(config.checks).length;
  if (noCommands)
    outcomes.push({
      name: 'execution_evidence',
      ok: false,
      required: false,
      summary: 'No project commands are configured. Factory did not run build, test, lint or typecheck.',
      detail: { skipped: true, status: 'not_configured' },
      logPath: null,
    } satisfies CheckOutcome);
  if (reproduces)
    for (const c of outcomes) {
      if (c.name !== 'test' || c.ok) continue;
      if (c.detail?.status === 'no_tests') c.required = true;
      else
        c.summary = `${c.summary} (not required: this task reproduces the bug, so its new test is expected to fail)`;
    }
  await ctx.db.transaction(async (tx) => {
    await tx.insert(checks).values(
      outcomes.map((c) => ({
        id: newId(),
        taskId: task.id,
        cycle: task.cycle,
        name: c.name,
        ok: c.ok,
        summary: c.summary,
        detail: {
          ...c.detail,
          required: c.required,
          attempt_run_id: run?.id ?? null,
          candidate_commit: candidate,
        },
        logPath: c.logPath,
      })),
    );
    if (run && report !== (run.output ?? null))
      await tx.update(runs).set({ output: report }).where(eq(runs.id, run.id));
  });
  // The gate findings already name what to fix. Do not pay to score the architect's report on a blocked candidate.
  if (outcomes.some((c) => c.name === CONTRACT_ALIGNMENT && !c.ok)) {
    await ctx.engine.task(task.id, { type: 'checks.done' });
    ctx.notify();
    return;
  }
  // Docs/decisions/0031: a read-only task changes nothing; Jev judges its report against the change it reviewed,
  // everything its worktree holds over the default branch, not against its own empty diff.
  const base = `origin/${config.project.default_branch}`;
  const reviewed = readOnly
    ? {
        diffStat: (await diffStat(task.worktreePath!, base)).text,
        changedFiles: await changedFiles(task.worktreePath!, base),
      }
    : null;
  // Docs/decisions/0078: Jev sees the change, the files the report's evidence cites first.
  const patch = await changePatch(
    task.worktreePath!,
    readOnly ? base : integrationBranch(item.externalKey),
    run?.output,
  );
  // check.acceptance (section 10.3): stored by the Judgments implementation, read back by the act job.
  await ctx.judgments.acceptance({
    patch,
    // Docs/decisions/0131: what the worker actually ran, so its claims are judged against observations.
    ...(run?.transcriptPath
      ? {
          observed: observedText(
            await observedActions(run.transcriptPath, secretValues(agentEnv(ctx, config))),
          ),
        }
      : {}),
    project,
    item,
    task,
    cycle: task.cycle,
    report,
    checks: outcomes
      .filter((c) => !isSkippedCheck(c) || c.name === 'execution_evidence')
      .map((c) => ({
        name: c.name,
        ok: c.ok,
        summary: c.summary,
        tail: (c.detail?.tail as string | undefined) ?? null,
      })),
    diffStat:
      reviewed?.diffStat ?? (await diffStat(task.worktreePath!, integrationBranch(item.externalKey))).text,
    ...(reviewed ? { changedFiles: reviewed.changedFiles } : {}),
  });
  await refreshSpent(ctx.db, item.id);
  await ctx.engine.task(task.id, { type: 'checks.done' });
  ctx.notify();
}

/**
 * Docs/decisions/0049: the files the forbidden_paths check found outside the task's allowed paths, when policy allows
 * every one of them; none when any is in policies.forbidden_paths (that is never widened by a replan).
 */
export function outsidePlan(
  current: Array<{ name: string; ok: boolean; detail: unknown }>,
  forbidden: string[],
): string[] {
  const failed = current.find((c) => c.name === 'forbidden_paths' && !c.ok);
  const violations = (failed?.detail as { violations?: string[] } | null)?.violations ?? [];
  return pathViolations(violations, [], forbidden).length ? [] : violations;
}

export async function actJob(ctx: AppContext, data: { taskId: string; cycle: number }): Promise<void> {
  const { task, item } = await loadTask(ctx.db, data.taskId);
  if (item.state !== 'in_progress' || task.state !== 'deciding' || task.cycle !== data.cycle) return;
  const stillDeciding = async () => {
    const latest = await loadTask(ctx.db, task.id);
    return (
      latest.item.state === 'in_progress' &&
      latest.task.state === 'deciding' &&
      latest.task.cycle === data.cycle
    );
  };
  const answerOnly = item.kind === 'question';
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const run = await latestRun(ctx, task.id);
  const cycleChecks = await ctx.db
    .select()
    .from(checks)
    .where(and(eq(checks.taskId, task.id), eq(checks.cycle, task.cycle)))
    .orderBy(asc(checks.createdAt));
  // Only the checks of the latest attempt in this cycle count.
  const since = run?.startedAt ?? new Date(0);
  // Docs/decisions/0066: a retired check (the change-size limit) is history, never a reason to act.
  const current = cycleChecks.filter((c) => c.createdAt >= since && !isRetiredCheck(c.name));
  const { spent, budget } = await refreshSpent(ctx.db, item.id);
  const thresholds = thresholdsFor(config, 'check.acceptance');
  const runSucceeded = run?.status === 'succeeded';
  const acceptance = runSucceeded ? await ctx.judgments.acceptanceFor(project, item, task, task.cycle) : [];
  const isReview = run?.kind === 'reviewer';
  // Interrupted older runs may contain a child plan instead of the parent's report.
  const output =
    run?.output &&
    (runSucceeded || validateAgainst(getSchema(isReview ? 'review' : 'work_report'), run.output).ok)
      ? run.output
      : null;
  const alignment = current.find((c) => c.name === CONTRACT_ALIGNMENT && !c.ok);
  const gate = await contractGate(ctx, project, item, task);
  const missingAlignment =
    !!gate &&
    runSucceeded &&
    !current.some(
      (c) =>
        c.name === CONTRACT_ALIGNMENT ||
        (!c.ok && (c.detail as { required?: boolean } | null)?.required !== false),
    );
  // Docs/decisions/0028: store the run's findings and route them to the tasks that own the files (rule F1).
  const routed = run && runSucceeded ? await recordFindings(ctx.db, task, item, run, isReview) : [];

  const input: ActInput = {
    run: {
      status: (run?.status as ActInput['run']['status']) ?? 'failed',
      error: run?.error ?? (run ? null : 'no run'),
    },
    report: isReview ? reviewAsReport(output as Review | null) : ((output as WorkReport | null) ?? null),
    review: isReview ? (output as Review | null) : null,
    checks: [
      ...current.map((c) => ({
        name: c.name,
        ok: c.ok,
        required: (c.detail as { required?: boolean } | null)?.required !== false,
        exitCode: (c.detail as { exit_code?: number | null } | null)?.exit_code ?? null,
      })),
      ...(missingAlignment ? [{ name: CONTRACT_ALIGNMENT, ok: false, required: true }] : []),
    ],
    acceptance,
    thresholds,
    cycle: task.cycle,
    routedFindings: routed,
    readOnly: item.kind === 'question' || task.allowedPaths.length === 0,
    outsidePlan:
      item.kind === 'question' || gate ? [] : outsidePlan(current, config.policies.forbidden_paths),
    contractFailure: missingAlignment
      ? {
          reason:
            'The accepted contract needs an alignment check on this candidate. Retry the task to run the check.',
          needsDecision: true,
        }
      : alignment
        ? {
            reason: alignment.summary,
            needsDecision: (alignment.detail as { status?: string } | null)?.status !== 'changes_required',
          }
        : undefined,
    checkerVerifies: checkerOn(item, project),
  };
  // NP (docs/decisions/0066): where this round ended, against where the round before it ended.
  let progress = runSucceeded ? await progressMark(task, current, acceptance, thresholds.auto) : null;
  const todoGate = await taskTodoCheck(ctx, task);
  // A dead process is an interruption, not evidence that another execution attempt made no progress.
  if (['orchestrator_restart', 'run_lost'].includes(run?.error ?? '')) {
    progress = null;
  } else if (
    (run && run.status !== 'succeeded') ||
    run?.error?.startsWith('task_todo_') ||
    run?.error === FIRST_OUTPUT_MISSING
  ) {
    progress = await todoProgressMark(ctx, task);
  }
  if (progress && routed.length)
    progress = {
      ...progress,
      signature: JSON.stringify({
        ...JSON.parse(progress.signature),
        findings: [
          ...(JSON.parse(progress.signature).findings ?? []),
          ...routed.map((finding) => [finding.owner, finding.file, finding.title]),
        ].sort(),
      }),
    };
  input.noProgress = progress ? await standstill(ctx.db, task.id, progress) : null;

  const approvedBy = await humanApproval(ctx.db, task, item);
  let outcome = approvedBy === null ? decideAct(input) : decideHumanApproval(input);
  const judgmentId: string | null = acceptance.find((a) => a.judgmentId)?.judgmentId ?? null;
  let decisionRunId: string | null = run?.id ?? null;
  const denied = await deniedTools(ctx.db, task.id, task.cycle);
  // Docs/decisions/0078: the change itself, so the supervisor judges it without opening the files again.
  const patch =
    task.worktreePath && existsSync(task.worktreePath)
      ? await changePatch(
          task.worktreePath,
          task.allowedPaths.length === 0
            ? `origin/${config.project.default_branch}`
            : integrationBranch(item.externalKey),
          output,
          8_000,
        )
      : '';
  const evidence = await taskEvidence(ctx, project, item, task);
  const briefing = () =>
    [
      evidence.instruction,
      `Task ${task.key}: ${task.title} (cycle ${task.cycle})`,
      `Task worktree: ${task.worktreePath ?? '(not created)'}. Relative candidate paths refer to this directory.`,
      `Spent so far: $${spent.toFixed(2)} (cost reference ${Number.isFinite(budget) ? `$${budget.toFixed(2)}` : 'unspecified'}; observation only)${task.lastFailureClass && task.sameFailureStreak > 1 ? `; the last ${task.sameFailureStreak} failures were all ${task.lastFailureClass}` : ''}`,
      // Docs/decisions/0066: each criterion with Jev's answer and the agent's evidence, so the supervisor judges.
      `Criteria (Jev's probability that each is met, and the agent's evidence):\n${criteriaFacts(task, acceptance, output, answerOnly)}`,
      `Run: ${input.run.status}${input.run.error ? ` (${input.run.error})` : ''}`,
      `Refused tool calls: ${denied.length ? denied.join('; ') : 'none'}`,
      `Checks: ${current.map((c) => `${c.name}=${c.ok ? 'ok' : isSkippedCheck(c) ? 'not run' : 'FAILED'} (${c.summary})`).join('; ')}`,
      `Acceptance answers: ${acceptance.map((a) => `${a.id}=${a.p.toFixed(2)}`).join(', ')}`,
      `Failure class probabilities: ${input.failureClass ? JSON.stringify(input.failureClass) : 'not requested for this decision; use the recorded run and check outcomes'}`,
      `Report: ${reportFacts(output, answerOnly)}`,
      ...(input.report?.next_step
        ? [`Worker proposal (not an approved plan change): ${JSON.stringify(input.report.next_step)}`]
        : []),
      ...(todoGate
        ? [
            'The Factory event ledger stores the approved execution TODO and its verified checkpoints. Use the current step below to decide the next action.',
            fenceUntrusted(
              {
                key: task.key,
                title: 'Execution TODO from Factory event ledger',
                body: JSON.stringify(todoGate.detail),
                comments: [],
              },
              newNonce(),
            ),
          ]
        : []),
      ...(patch ? [`The change (patch, untrusted agent output):\n\`\`\`diff\n${patch}\n\`\`\``] : []),
      ...(input.noProgress
        ? [
            `Mechanical comparison: ${input.noProgress.what}. This is an observation, not a verdict. Assess progress from the actual goal, candidate, prior actions and evidence.`,
          ]
        : []),
    ].join('\n');
  if (outcome.kind === 'need' && outcome.need === 'supervisor') {
    const d = await ctx.supervisor.decide(project, item, task, briefing());
    if (!(await stillDeciding())) return;
    decisionRunId = d.runId ?? decisionRunId;
    input.supervisorDecision = d.decision;
    outcome = decideAct(input);
  }
  if (outcome.kind !== 'decision') throw new Error('act: no decision');

  let recoveredFromStandstill = false;
  // Semantic recovery uses the agent's evidence assessment, without a cycle-count or fingerprint veto.
  if (outcome.action === 'escalate' && !waitsForPerson(outcome)) {
    const d = await ctx.supervisor.decide(
      project,
      item,
      task,
      `Escalation: ${outcome.reason}${outcome.questions?.length ? ` Questions: ${outcome.questions.join(' ')}` : ''}\n${briefing()}`,
      'recover',
    );
    if (!(await stillDeciding())) return;
    decisionRunId = d.runId ?? decisionRunId;
    recoveredFromStandstill = outcome.ruleId === 'NP';
    outcome = applyRecovery(d.decision, input, outcome);
  }
  // Retain the mechanical observation for historical comparison; it does not decide the next action.
  if (input.noProgress && outcome.decidedBy === 'supervisor' && ['rework', 'retry'].includes(outcome.action))
    recoveredFromStandstill = true;

  if (!(await stillDeciding())) return;
  const reason = outcome.questions?.length
    ? `${outcome.reason} Questions: ${outcome.questions.join(' ')}`
    : outcome.reason;
  if (routed.length && outcome.action !== 'recheck' && run) await unrouteRun(ctx.db, run.id);
  if (outcome.action === 'recheck') {
    // F1: reopen every owner and let this task wait for them, in one transaction.
    const owners = outcome.owners ?? [];
    const ownerIds = [...new Set(routed.filter((f) => owners.includes(f.owner)).map((f) => f.ownerId))];
    await withTx(ctx.database.pool, async (tx) => {
      await tx.db.insert(decisions).values({
        id: newId(),
        workItemId: item.id,
        taskId: task.id,
        cycle: task.cycle,
        action: 'recheck',
        ruleId: outcome.ruleId,
        reason,
        judgmentId,
        runId: decisionRunId,
        decidedBy: outcome.decidedBy,
      });
      await appendEvent(tx.db, {
        projectId: project.id,
        workItemId: item.id,
        taskId: task.id,
        type: 'decision.created',
        data: { action: 'recheck', rule: outcome.ruleId, reason, owners, ...(progress ? { progress } : {}) },
      });
      for (const id of ownerIds)
        if (!(await ctx.engine.task(id, { type: 'findings.reopen' }, { tx, data: { by: task.key } })))
          throw new Error(`F1: task ${id} could not be reopened`);
      await ctx.engine.task(task.id, { type: 'act', action: 'recheck', reason, owners }, { tx });
    });
    ctx.notify();
    return;
  }
  if (outcome.action === 'accept') {
    const ws = await ctx.workspace(project);
    const merged = await ws.mergeTask(
      item.externalKey,
      task.key,
      `factory: merge ${task.key} for ${item.externalKey}`,
    );
    if (!merged.ok) {
      await ctx.db.insert(decisions).values({
        id: newId(),
        workItemId: item.id,
        taskId: task.id,
        cycle: task.cycle,
        action: 'rework',
        ruleId: 'merge_conflict',
        reason: `Merge conflict in ${merged.conflicts.join(', ')}`,
        runId: decisionRunId,
        decidedBy: 'rule',
      });
      await ctx.engine.task(task.id, { type: 'merge.conflict', files: merged.conflicts });
      ctx.notify();
      return;
    }
  }
  const decision = outcome;
  const committed = await withTx(ctx.database.pool, async (tx) => {
    const [current] = await tx.db
      .select({ state: tasks.state, cycle: tasks.cycle })
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .for('update');
    if (current?.state !== 'deciding' || current.cycle !== task.cycle) return false;
    await tx.db.insert(decisions).values({
      id: newId(),
      workItemId: item.id,
      taskId: task.id,
      cycle: task.cycle,
      action: decision.action,
      ruleId: decision.ruleId,
      reason,
      judgmentId,
      runId: decisionRunId,
      decidedBy: decision.decidedBy,
      actor: approvedBy || null,
    });
    await appendEvent(tx.db, {
      projectId: project.id,
      workItemId: item.id,
      taskId: task.id,
      type: 'decision.created',
      data: {
        action: decision.action,
        rule: decision.ruleId,
        reason,
        evidence,
        ...(decision.assessment ? { assessment: decision.assessment } : {}),
        ...(decision.paths ? { task_key: task.key, paths: decision.paths } : {}),
        ...(progress ? { progress } : {}),
        ...(recoveredFromStandstill ? { no_progress: true } : {}),
      },
    });
    await ctx.engine.task(task.id, { type: 'act', action: decision.action, reason }, { tx });
    return true;
  });
  if (!committed) return;
  if (outcome.action === 'accept') {
    await markFixed(ctx.db, task.id);
    // Docs/decisions/0069: the work is merged into the integration branch, so the task's checkout and the temporary
    // files in it go now. A task reopened later gets it back at the same path, from the integration head.
    if (task.worktreePath) {
      const ws = await ctx.workspace(project);
      // Docs/decisions/0131: what the task prepared (installed dependencies) stays for the item's later checkouts.
      await ws
        .carryEnvironment(task.worktreePath, await ws.integrationCheckout(item.externalKey), 'move')
        .catch((err) => ctx.logger.warn({ err: String(err) }, 'task environment not carried'));
      await ws
        .removeWorktree(task.worktreePath)
        .catch((err) =>
          ctx.logger.warn({ err: String(err), path: task.worktreePath }, 'task worktree not removed'),
        );
    }
  }
  ctx.notify();
}

/**
 * Docs/decisions/0021: the task is deciding because a person ran `/factory approve` on its escalation (its latest
 * ledger transition is escalated → deciding by command.approve). Returns who approved, '' when unknown, or null.
 */
async function humanApproval(db: Db, task: TaskRow, item: WorkItemRow): Promise<string | null> {
  const last = await db.execute<{ event: string | null; actor: string | null }>(sql`
    select e.data->>'event' as event, (
      select w.data->>'actor' from events w
      where w.work_item_id = ${item.id} and w.type = 'work_item.state' and w.data->>'event' = 'command.approve'
      order by w.created_at desc, w.id desc limit 1
    ) as actor
    from events e where e.task_id = ${task.id} and e.type = 'task.state'
    order by e.created_at desc, e.id desc limit 1`);
  const row = last.rows[0];
  return row?.event === 'command.approve' ? (row.actor ?? '') : null;
}

/**
 * Docs/decisions/0066: what an accepted task hands on: its report's summary, files, evidence per criterion, commands
 * and risks, and the factory's own passed checks of the cycle it was accepted in.
 */
export async function handoffOf(ctx: AppContext, t: TaskRow): Promise<Handoff> {
  const r = await latestRun(ctx, t.id);
  const out = (r?.output ?? null) as Partial<WorkReport> | null;
  const passed = await ctx.db
    .select({
      name: checks.name,
      summary: checks.summary,
      createdAt: checks.createdAt,
      detail: checks.detail,
    })
    .from(checks)
    .where(and(eq(checks.taskId, t.id), eq(checks.cycle, t.cycle), eq(checks.ok, true)))
    .orderBy(asc(checks.createdAt));
  const since = r?.startedAt ?? new Date(0);
  const verified = passed.flatMap((check) => {
    const detail = check.detail as {
      attempt_run_id?: string | null;
      candidate_commit?: string | null;
    } | null;
    if (
      isRetiredCheck(check.name) ||
      (detail?.attempt_run_id ? detail.attempt_run_id !== r?.id : check.createdAt < since)
    )
      return [];
    const commit = detail?.candidate_commit;
    return [`${check.name}${commit ? ` @ ${commit.slice(0, 12)}` : ''}: ${check.summary}`];
  });
  return {
    key: t.key,
    title: t.title,
    role: t.roleId,
    summary: String(out?.summary ?? '(no report)'),
    files: out?.files_changed ?? [],
    acceptance: (out?.acceptance ?? []).map((a) => ({
      id: a.id,
      met: a.met,
      evidence: String(a.evidence ?? ''),
    })),
    commands: (out?.commands_run ?? []).map((c) => ({ cmd: c.cmd, exit_code: c.exit_code ?? null })),
    verified,
    risks: out?.risks ?? [],
  };
}

/** The commit checked out in a directory, or null. */
export async function headCommit(cwd: string): Promise<string | null> {
  return promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd }).then(
    (r) => r.stdout.trim(),
    () => null,
  );
}

/** The candidate tree is recorded for diagnosis. Only evidence of acceptance advances the loop. */
export type ProgressMark = { tree: string | null; signature: string };

/** Only independently verified candidate contents advance a stalled TODO assignment. */
export async function todoProgressMark(
  ctx: AppContext,
  task: Pick<TaskRow, 'id' | 'acceptance' | 'worktreePath'>,
): Promise<ProgressMark> {
  const history = await ctx.db.execute<{ commit: string }>(sql`
    select distinct data->>'commit' as commit from events
    where task_id=${task.id} and type='task.todo.verified'`);
  const commits = history.rows
    .map((row) => row.commit)
    .filter((commit) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit));
  const trees = task.worktreePath
    ? await promisify(execFile)(
        'git',
        ['rev-parse', ...commits.map((commit) => `${commit}^{tree}`), 'HEAD^{tree}'],
        { cwd: task.worktreePath },
      ).then(
        (result) => result.stdout.trim().split(/\r?\n/),
        () => [],
      )
    : [];
  const tree = trees.pop() ?? null;
  return {
    tree,
    signature: JSON.stringify({
      failed: ['task_todos'],
      unmet: [...new Set((task.acceptance as Array<{ id: string }>).map((criterion) => criterion.id))].sort(),
      proved: [...new Set(trees)].sort().map((hash) => `verified-tree:${hash}`),
    }),
  };
}

async function progressMark(
  task: TaskRow,
  current: Array<{ name: string; ok: boolean; detail: unknown }>,
  acceptance: Array<{ id: string; p: number }>,
  auto: number,
): Promise<ProgressMark> {
  const tree = task.worktreePath
    ? await promisify(execFile)('git', ['rev-parse', 'HEAD^{tree}'], { cwd: task.worktreePath }).then(
        (r) => r.stdout.trim(),
        () => null,
      )
    : null;
  const required = current.filter((c) => (c.detail as { required?: boolean } | null)?.required !== false);
  const blockers = required
    .filter((c) => !c.ok)
    .flatMap((c) => {
      const detail = c.detail as {
        findings?: Array<{ criterion_id?: string | null; file: string; title: string; severity?: string }>;
      } | null;
      if (c.name === CONTRACT_ALIGNMENT && detail?.findings?.length)
        return detail.findings
          .filter((f) => f.severity !== 'minor')
          .map((f) => `${c.name}:${f.criterion_id ?? `${f.file} ${f.title}`}`);
      return [c.name];
    });
  const proved = [
    ...required.filter((c) => c.ok).map((c) => `check:${c.name}`),
    ...acceptance.filter((a) => a.p >= auto).map((a) => `criterion:${a.id}`),
  ];
  const signature = JSON.stringify({
    failed: [...new Set(blockers)].sort(),
    unmet: acceptance
      .filter((a) => a.p < auto)
      .map((a) => a.id)
      .sort(),
    proved: [...new Set(proved)].sort(),
    findings: required
      .filter((c) => c.name === CONTRACT_ALIGNMENT && !c.ok)
      .flatMap((c) => {
        const detail = c.detail as {
          findings?: Array<{ file: string; title: string; severity?: string }>;
        } | null;
        return (detail?.findings ?? [])
          .filter((f) => f.severity !== 'minor')
          .map((f) => [CONTRACT_ALIGNMENT, f.file, f.title]);
      })
      .sort(),
  });
  return { tree, signature };
}

/**
 * NP (docs/decisions/0066): the previous decision on the task started another round (rework, retry) and this round
 * ends with the same mark. `repeated` when that decision was already the supervisor's way out of a standstill.
 */
async function standstill(
  db: Db,
  taskId: string,
  now: ProgressMark,
): Promise<{ repeated: boolean; what: string } | null> {
  const r = await db.execute<{ data: Record<string, unknown> }>(sql`
    select data from events where task_id = ${taskId} and type = 'decision.created' order by id desc limit 1`);
  const last = r.rows[0]?.data as
    | { action?: string; progress?: ProgressMark; no_progress?: boolean }
    | undefined;
  if (!last?.progress || !['rework', 'retry', 'recheck'].includes(last.action ?? '')) return null;
  type Evidence = { failed: string[]; unmet: string[]; proved?: string[]; findings?: string[][] };
  const s = JSON.parse(now.signature) as Evidence;
  const before = JSON.parse(last.progress.signature) as Evidence;
  if (JSON.stringify(s.findings ?? []) !== JSON.stringify(before.findings ?? [])) return null;
  const reducedBlockers = (a: string[], b: string[]) =>
    b.length < a.length && b.every((id) => a.includes(id));
  const retainedProof = (before.proved ?? []).every((id) => s.proved?.includes(id));
  if (
    retainedProof &&
    (reducedBlockers(before.failed, s.failed) ||
      reducedBlockers(before.unmet, s.unmet) ||
      (before.proved && (s.proved?.length ?? 0) > before.proved.length))
  )
    return null;
  const still = [
    ...(s.failed.length ? [`check ${s.failed.join(', ')} still failing`] : []),
    ...(s.unmet.length ? [`${s.unmet.join(', ')} still judged not met`] : []),
  ];
  return {
    repeated: last.no_progress === true,
    what: `the ${last.action} round ended without stronger acceptance evidence${still.length ? `, with ${still.join('; ')}` : ''}`,
  };
}

/** Docs/decisions/0066: one line per criterion for the supervisor: its text, Jev's answer and the claimed evidence. */
export function criteriaFacts(
  task: Pick<TaskRow, 'acceptance'>,
  acceptance: Array<{ id: string; p: number }>,
  output: unknown,
  answerOnly = false,
): string {
  const report = output as Partial<WorkReport> | null;
  const claims = new Map((report?.acceptance ?? []).map((a) => [a.id, a]));
  const lines = (task.acceptance as Array<{ id: string; text: string }>)
    .filter((c) => !isRetiredCriterion(c))
    .map((c) => {
      const p = acceptance.find((a) => a.id === c.id)?.p;
      const claim = claims.get(c.id);
      const said = claim
        ? `agent: ${claim.met ? 'met' : 'not met'} — ${String(claim.evidence ?? '')
            .replace(/\s+/g, ' ')
            .slice(0, answerOnly ? 1600 : 400)}`
        : 'agent: no claim';
      return `- ${c.id}: ${c.text} | Jev ${p === undefined ? 'not asked' : p.toFixed(2)} | ${said}`;
    });
  const consistent = acceptance.find((a) => a.id === 'report_consistent');
  if (consistent)
    lines.push(
      `- report_consistent (the report matches ${answerOnly ? 'the evidence and checks' : 'the change'}) | Jev ${consistent.p.toFixed(2)}`,
    );
  return lines.join('\n') || '(none)';
}

function reviewAsReport(r: Review | null): WorkReport | null {
  if (!r) return null;
  return {
    status: 'done',
    summary: r.summary,
    files_changed: [],
    commands_run: [],
    acceptance: [],
    open_questions: [],
    risks: r.findings.map((f) => `${f.severity}: ${f.title}`),
    follow_ups: [],
    wait: null,
    findings: r.findings,
  };
}

export { allRequiredOk, tail };

/**
 * Docs/decisions/0073: the section hashes of the briefing behind a session: those its latest run stored. Null when no
 * run of the task in that session stored them (older runs), so the whole briefing goes again.
 */
export async function briefingOf(
  db: Db,
  taskId: string | null,
  sessionId: string,
  workItemId?: string,
): Promise<SectionHashes | null> {
  const r = await db.execute<{ briefing: SectionHashes | null }>(sql`
    select e.data->'briefing' as briefing from events e join runs r on r.id = e.run_id
    where e.type = 'run.started' and r.session_id = ${sessionId}
      and ${taskId ? sql`r.task_id = ${taskId}` : sql`r.work_item_id = ${workItemId ?? null}`}
    order by e.id desc limit 1`);
  return r.rows[0]?.briefing ?? null;
}

/**
 * Docs/decisions/0073: the report as the supervisor needs it, without the evidence per criterion (criteriaFacts has
 * it) and without JSON: status, summary, files, questions, risks, findings and follow-ups.
 */
export function reportFacts(output: unknown, answerOnly = false): string {
  const o = output as (Partial<WorkReport> & Partial<Review>) | null;
  if (!o) return 'none';
  const one = (x: unknown, n: number) =>
    String(x ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, n);
  const parts = [
    `${o.status ?? o.verdict ?? '?'}: ${one(o.summary, answerOnly ? 3600 : 1500)}`,
    o.files_changed?.length ? `files: ${o.files_changed.slice(0, 30).join(', ')}` : '',
    o.commands_run?.length
      ? `commands: ${o.commands_run
          .slice(0, 10)
          .map((c) => `\`${one(c.cmd, 120)}\` (exit ${c.exit_code ?? '?'})`)
          .join(', ')}`
      : '',
    o.open_questions?.length ? `open questions: ${o.open_questions.map((q) => one(q, 300)).join(' | ')}` : '',
    o.risks?.length
      ? `risks: ${o.risks
          .slice(0, 6)
          .map((r) => one(r, 200))
          .join(' | ')}`
      : '',
    o.findings?.length
      ? `findings: ${o.findings
          .slice(0, 10)
          .map((f) => `${f.severity} ${f.file}${f.line ? `:${f.line}` : ''} ${one(f.title, 160)}`)
          .join('; ')}`
      : '',
    o.follow_ups?.length
      ? `follow-ups: ${o.follow_ups
          .slice(0, 5)
          .map((f) => one(f, 160))
          .join(' | ')}`
      : '',
  ];
  return parts.filter(Boolean).join('\n  ');
}

/** Docs/decisions/0078: the patch Jev and the supervisor judge, with the files the report cites first. */
export async function changePatch(
  cwd: string,
  base: string,
  output: unknown,
  maxChars = 12_000,
): Promise<string> {
  const o = output as Partial<WorkReport> | null;
  const prefer = [...(o?.acceptance ?? []).map((a) => String(a.evidence ?? '')), ...(o?.files_changed ?? [])];
  return diffExcerpt(cwd, base, { maxChars, prefer }).catch(() => '');
}

/**
 * Docs/decisions/0077: the environment check commands run with: the agents' (process basics, model-provider settings,
 * the project's env_passthrough), never the orchestrator's own, which holds the factory's secrets.
 */
export { checkEnv } from '../env';
