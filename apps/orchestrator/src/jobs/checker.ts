// Docs/decisions/0029: the work item's Check phase (the checker run) and its Act (rules C1–C4).
import { join } from 'node:path';
import { type CheckOutcome, commandChecks, isRetiredCheck } from '@factory/checks';
import { type WorkReport, getSchema } from '@factory/contracts';
import {
  type Db,
  and,
  appendEvent,
  asc,
  decisions,
  desc,
  eq,
  isNull,
  newId,
  plans,
  runs,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import {
  type ItemCheckInput,
  type ItemCheckOutcome,
  REPORT_CONSISTENT,
  REPORT_CONSISTENT_TEXT,
  type WorkItemRow,
  checkerBriefing,
  decideItemCheck,
  itemCriteria,
  resumeBriefing,
  sectionHashes,
} from '@factory/engine';
import { secretValues, throttleEvents } from '@factory/harness';
import { currentRoleVersion, resolveRole, thresholdsFor, tierModel } from '@factory/registry';
import { type WorkspaceManager, diffStat } from '@factory/workspace';
import { checkCacheFor } from '../check-cache';
import {
  type AppContext,
  type ProjectRow,
  configOf,
  loadProject,
  logAgentEvents,
  noteUsageLimit,
  sandboxFor,
  storeRunLog,
} from '../context';
import { peopleComments } from '../conversation';
import { latestRun } from '../effects';
import {
  type FailedCheckFact,
  type ItemFactsInput,
  pendingItemAction,
  superviseItem,
} from '../item-decision';
import { activePreferences } from '../preferences';
import { projectPath } from '../project-dir';
import { costObservationFields, refreshSpent, runCostObservation, sessionCostBefore } from '../spend';
import { assertNotLimited } from '../usage-limit';
import { bisectCheck } from './bisect';
import { type ObservedActions, observedActions, observedText } from './command-evidence';
import { type ItemFinding, checkerRecheckFor, recordItemFindings, unrouteRound } from './findings';
import { markReady } from './pr';
import { agentEnv, briefingOf, changePatch, checkEnv, handoffOf, headCommit } from './work';

/** Items of these kinds have no PR, so they skip the checker. */
const SKIPS_CHECKER = new Set(['question', 'idea']);

export const checkerOn = (item: WorkItemRow, project: ProjectRow): boolean =>
  configOf(project).policies.checker && !SKIPS_CHECKER.has(item.kind ?? '');

/** The Check round: one more than the C2 and C3 decisions so far (each sends the item back to work). */
async function checkRound(db: Db, workItemId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from decisions
        where work_item_id = ${workItemId} and task_id is null and rule_id in ('C2', 'C3')`,
  );
  return (r.rows[0]?.n ?? 0) + 1;
}

async function activePlanTasks(db: Db, workItemId: string) {
  const [plan] = await db
    .select()
    .from(plans)
    .where(and(eq(plans.workItemId, workItemId), eq(plans.active, true)));
  const planTasks = plan
    ? await db.select().from(tasks).where(eq(tasks.planId, plan.id)).orderBy(asc(tasks.createdAt))
    : [];
  return { plan, planTasks: planTasks.filter((t) => t.state === 'accepted') };
}

/**
 * Failed full checks on the merged branch (section 11.3): each failed command check is placed by bisect on the
 * task merge that broke it, then C2–C4 decide. Returns false when every failure was flaky (the checks passed).
 */
export async function placeFailedChecks(
  ctx: AppContext,
  item: WorkItemRow,
  ws: WorkspaceManager,
  checkout: string,
  failed: CheckOutcome[],
): Promise<boolean> {
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const round = await checkRound(ctx.db, item.id);
  const { planTasks } = await activePlanTasks(ctx.db, item.id);
  const commands = new Map(commandChecks(config.checks).map((c) => [c.name, c]));
  const brokenBase: string[] = [];
  const unplaced: string[] = [];
  const found: ItemFinding[] = [];
  // Docs/decisions/0131: what bisect observed, for the supervisor when the rules leave the failure to it.
  const failures: FailedCheckFact[] = [];
  const tailOf = (c: CheckOutcome) => String(c.detail?.tail ?? '');
  for (const f of failed) {
    const check = commands.get(f.name);
    // Path and size checks are not commands; they cannot be run at another commit.
    if (!check) {
      unplaced.push(f.name);
      failures.push({
        name: f.name,
        summary: f.summary,
        tail: tailOf(f),
        bisect: 'Not a command; it cannot be run at another commit.',
      });
      continue;
    }
    const r = await bisectCheck({
      ws,
      externalKey: item.externalKey,
      baseRef: `origin/${config.project.default_branch}`,
      check,
      checkout,
      logDir: projectPath(ctx, project, 'runs', `bisect-${item.id}`, String(round), f.name.replace(':', '-')),
      cache: checkCacheFor(ctx.db, project.id),
      env: checkEnv(config),
    });
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      type: 'integration.bisected',
      data: {
        check: f.name,
        result: r.kind,
        ...(r.kind === 'placed' ? { task: r.taskKey, commit: r.commit, probes: r.probes } : {}),
      },
    });
    if (r.kind === 'flaky') continue;
    if (r.kind === 'broken_base') {
      brokenBase.push(f.name);
      failures.push({
        name: f.name,
        summary: f.summary,
        tail: tailOf(f),
        bisect: `Run again on the merged branch: failed again. At the branch's base, before any task was merged: failed too (${r.check.summary}). The output at the base:\n\n${tailOf(r.check).slice(-1500)}`,
      });
      continue;
    }
    // A failure bisect could not place on a task merge is stored unrouted: C3 replans it.
    found.push({
      ownerKey: r.taskKey,
      finding: {
        severity: 'major',
        file: `check:${f.name}`,
        line: null,
        title: `${f.summary} on the merged branch`,
        detail: `${f.summary}. It passes before ${r.taskKey ?? 'a commit that is not a task merge'} was merged (${r.commit?.slice(0, 12) ?? 'head'}) and fails after.\n\nLog tail:\n${String(f.detail?.tail ?? '')}`,
        criterion_id: null,
      },
    });
  }
  if (!brokenBase.length && !unplaced.length && !found.length) return false;
  const { routed, unrouted } = await recordItemFindings(ctx.db, item, planTasks, null, round, found);
  const outcome = decideItemCheck({
    checksOk: false,
    brokenBase,
    unplacedChecks: unplaced,
    checker: null,
    report: null,
    acceptance: [],
    thresholds: thresholdsFor(config, 'check.acceptance'),
    routed,
    unrouted,
  });
  await applyItemCheck(ctx, item, outcome, {
    round,
    runId: null,
    judgmentId: null,
    routed,
    criteria: [],
    facts: { checksOk: false, failures, checkout },
  });
  return true;
}

/**
 * Docs/decisions/0066: the integration checks that passed on `head`, when the latest integration check ran on exactly
 * that commit and every required check passed there; null otherwise (the checker then runs them itself).
 */
export async function verifiedOn(
  db: Db,
  workItemId: string,
  head: string | null,
): Promise<{ commit: string; checks: string[] } | null> {
  if (!head) return null;
  const r = await db.execute<{
    data: { ok?: boolean; head?: string; checks?: Array<{ name: string; ok: boolean; summary: string }> };
  }>(sql`
    select data from events where work_item_id = ${workItemId} and type = 'integration.checked'
    order by id desc limit 1`);
  const d = r.rows[0]?.data;
  if (!d?.ok || d.head !== head) return null;
  const passed = (d.checks ?? []).filter(
    (c) => c.ok && !isRetiredCheck(c.name) && c.name !== 'forbidden_paths',
  );
  return passed.length ? { commit: head, checks: passed.map((c) => `${c.name}: ${c.summary}`) } : null;
}

/** The checker run: the merged change against the issue, in a throwaway worktree of the integration head. */
export async function checkerJob(ctx: AppContext, data: { workItemId: string }): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || item.state !== 'accepting') return;
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const log = ctx.logger.child({ project: project.slug, work_item: item.id, job: 'checker' });
  const round = await checkRound(ctx.db, item.id);
  const { plan, planTasks } = await activePlanTasks(ctx.db, item.id);
  const criteria = itemCriteria(planTasks);

  const ws = await ctx.workspace(project);
  const cwd = await ws.checkerWorktree(item.externalKey);
  // Docs/decisions/0131: the checker starts from the environment the integration checks ran in.
  await ws.carryEnvironment(await ws.integrationCheckout(item.externalKey), cwd, 'copy');
  // What Jev sees of the merged change; it differs between rounds whenever the work changed.
  const merged = await diffStat(cwd, `origin/${config.project.default_branch}`);
  const roleRow = await currentRoleVersion(ctx.db, 'checker');
  if (!roleRow) throw new Error('role checker has no published version');
  const resolved = resolveRole(roleRow, {
    configDir: ctx.registry.configDir,
    repoDir: ws.repoDir,
    defaultModel: tierModel(config),
  });
  // ADR 0108: costs and historical references remain observable.
  const cost = await runCostObservation(ctx.db, {
    roleId: 'checker',
    roleCapUsd: resolved.budget.max_cost_usd,
    workItemId: item.id,
    taskId: null,
    projectId: project.id,
    timeZone: config.project.timezone,
    dailyUsd: config.budgets.daily_usd,
  });
  const role = { ...resolved, budget: { ...resolved.budget, max_cost_usd: cost.roleReferenceUsd } };
  // Docs/decisions/0055, 0076: while the harness's account is out of usage, the checker waits for the reset: the job
  // wrapper sends it again for then.
  assertNotLimited(ctx, role.harness);
  const goals = new Map(
    ((plan?.body as { tasks?: Array<{ key: string; goal: string }> } | undefined)?.tasks ?? []).map((t) => [
      t.key,
      t.goal,
    ]),
  );
  // Docs/decisions/0066: each task's evidence, and the full checks already passed on this very commit.
  const taskReports = [];
  for (const t of planTasks) {
    const h = await handoffOf(ctx, t);
    taskReports.push({ ...h, goal: goals.get(t.key) ?? t.title });
  }
  const verified = await verifiedOn(ctx.db, item.id, await headCommit(cwd));
  const projectChecks = commandChecks(config.checks);
  const tracker = await ctx.trackers.forProject(project.id, item.provider as 'github' | 'linear');
  const comments = tracker
    ? ((await tracker.getIssue(item.externalId).catch(() => null))?.comments ?? [])
    : [];
  const briefing = checkerBriefing({
    workItemKey: item.externalKey,
    planSummary: (plan?.body as { summary?: string } | undefined)?.summary ?? item.title,
    tasks: taskReports,
    criteria,
    checks: projectChecks,
    verified,
    recheck: round > 1 ? await checkerRecheckFor(ctx.db, item.id, round) : null,
    preferences: await activePreferences(ctx.db, item.projectId),
    issue: {
      key: item.externalKey,
      title: item.title,
      body: item.body,
      comments: await peopleComments(ctx.db, item.id, comments),
    },
  });

  // A later round resumes the previous checker session, so it remembers what it found; a retry starts fresh.
  const [previous] = await ctx.db
    .select({ sessionId: runs.sessionId })
    .from(runs)
    .where(and(eq(runs.workItemId, item.id), eq(runs.kind, 'checker'), eq(runs.status, 'succeeded')))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  const [retry] = await ctx.db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.workItemId, item.id),
        isNull(decisions.taskId),
        eq(decisions.ruleId, 'C0'),
        eq(decisions.cycle, round),
      ),
    );
  const resumeSessionId = retry ? undefined : (previous?.sessionId ?? undefined);
  // Docs/decisions/0073: a later round's session already holds the briefing; it gets the recheck and what changed.
  const resumed = resumeBriefing(
    briefing,
    resumeSessionId ? await briefingOf(ctx.db, null, resumeSessionId, item.id) : null,
    `# Check ${item.externalKey}: round ${round}`,
  );
  // Docs/decisions/0131: the supervisor sent the checker back with what to verify.
  const recheck = await pendingItemAction(ctx.db, item.id, 'recheck');
  const prompt = recheck
    ? `${resumed.text}\n\n## The supervisor asks you to verify\n\nYour last report did not settle this work item. ${recheck.reason}\n\nVerify this by running or exercising it on the merged change, and report what you observed:\n${recheck.instructions}`
    : resumed.text;
  const adapter = ctx.harnesses[role.harness];
  const runId = newId();
  await ctx.db.insert(runs).values({
    id: runId,
    workItemId: item.id,
    kind: 'checker',
    roleId: role.id,
    roleVersion: role.version,
    harness: role.harness,
    harnessVersion: ctx.harnessVersions[role.harness] ?? 'unknown',
    cycle: round,
    argv: [],
    status: 'running',
    sessionId: resumeSessionId ?? null,
    startedAt: new Date(),
  });
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    runId,
    type: 'run.started',
    data: {
      key: 'checker',
      cycle: round,
      harness: role.harness,
      role: role.id,
      briefing: sectionHashes(briefing),
      ...(resumed.resumed ? { resumed_with: resumed.sent } : {}),
    },
  });
  ctx.notify();
  log.info(
    {
      run: runId,
      role: role.id,
      role_version: role.version,
      harness: role.harness,
      model: role.model ?? null,
      round,
      max_minutes: role.budget.max_minutes,
      ...costObservationFields(cost),
    },
    'checker started',
  );
  const controller = ctx.runs.register(runId, item.id, null, role.harness);
  const publish = logAgentEvents(
    log,
    runId,
    throttleEvents((e) => {
      storeRunLog(ctx, {
        projectId: project.id,
        workItemId: item.id,
        runId,
        type: 'run.log',
        data: e,
      });
    }),
  );
  let result: Awaited<ReturnType<typeof adapter.run>>;
  try {
    result = await adapter.run(
      {
        runId,
        projectSlug: project.slug,
        cwd,
        role,
        prompt,
        outputSchema: getSchema(role.outputSchema),
        resumeSessionId,
        resumeSessionCostUsd: await sessionCostBefore(ctx.db, resumeSessionId ?? null),
        timeoutMs: Math.min(role.budget.max_minutes, config.budgets.task_wall_clock_minutes) * 60_000,
        env: agentEnv(ctx, config),
        checkCommands: projectChecks.map((c) => c.command),
        fullTestCommand: projectChecks.find((c) => c.name === 'test')?.command,
        container: sandboxFor(ctx.env, config, role),
      },
      publish,
      controller.signal,
    );
  } finally {
    ctx.runs.release(runId);
  }
  noteUsageLimit(ctx, role.harness, result);
  // The checker cannot wait for a person (docs/decisions/0080): its ask rules deny, so it never ends deferred.
  const status =
    result.error === 'cancelled' ? 'cancelled' : result.status === 'deferred' ? 'failed' : result.status;
  await ctx.db
    .update(runs)
    .set({
      status,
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
        ...(result.usage.sessionCostUsd !== undefined
          ? { session_cost_usd: result.usage.sessionCostUsd }
          : {}),
      },
      transcriptPath: result.transcriptPath,
      argv: result.argv,
      output: result.output as object | null,
      outputValid: result.status === 'succeeded',
      error: result.error ?? (result.validationErrors.length ? result.validationErrors.join('; ') : null),
    })
    .where(eq(runs.id, runId));
  await refreshSpent(ctx.db, item.id);
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    runId,
    type: 'run.finished',
    data: {
      status: result.status,
      cost_usd: result.usage.costUsd,
      error: result.error,
      wrap_up: result.wrapUp ?? null,
    },
  });
  log.info({ run: runId, status, round }, 'checker finished');
  // Stopped, paused or superseded while it ran: whatever moved the item decides what comes next.
  const [now] = await ctx.db.select().from(workItems).where(eq(workItems.id, item.id));
  if (!now || now.state !== 'accepting') return;

  const ok = status === 'succeeded';
  const report = ok ? (result.output as WorkReport) : null;
  // Docs/decisions/0131: what the checker actually ran, from its transcript, apart from what its report says.
  const observed = await observedActions(result.transcriptPath, secretValues(agentEnv(ctx, config)));
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    runId,
    type: 'checker.observed',
    data: observedSummary(observed),
  });
  const acceptance = ok
    ? await ctx.judgments.acceptance({
        project,
        item,
        task: { id: null, key: `${item.externalKey}/check`, title: item.title, acceptance: criteria },
        cycle: round,
        report,
        // The full checks that passed on this commit (0066) and the merged change: without them Jev, or its
        // fallback, judged a criterion the checker proved from the checker's word alone, found the evidence
        // missing, and the PR listed every criterion as uncertain (docs/decisions/0123).
        checks: (verified?.checks ?? []).map((c) => {
          const at = c.indexOf(': ');
          return { name: c.slice(0, at), ok: true, summary: c.slice(at + 2), tail: null };
        }),
        diffStat: merged.text,
        patch: await changePatch(cwd, `origin/${config.project.default_branch}`, report),
        observed: observedText(observed),
      })
    : [];
  const { routed, unrouted } = report
    ? await recordItemFindings(
        ctx.db,
        item,
        planTasks,
        runId,
        round,
        report.findings.map((finding) => ({ finding })),
      )
    : { routed: [], unrouted: [] };
  const input: ItemCheckInput = {
    checksOk: true,
    brokenBase: [],
    unplacedChecks: [],
    checker: { status, error: result.error ?? null },
    report,
    acceptance,
    thresholds: thresholdsFor(config, 'check.acceptance'),
    routed,
    unrouted,
  };
  const decided = decideItemCheck(input);
  await applyItemCheck(ctx, item, decided, {
    round,
    runId,
    judgmentId: acceptance.find((a) => a.judgmentId)?.judgmentId ?? null,
    routed,
    criteria,
    facts: {
      checksOk: true,
      report,
      checkerStatus: `${status}${result.error ? ` (${result.error})` : ''}`,
      observed: observedText(observed),
      acceptance,
      ...(decided.uncertain ? { uncertain: decided.uncertain } : {}),
      checkout: cwd,
    },
  });
}

/** The ledger's account of a checker run's observed actions: counts and the commands, without their output. */
export function observedSummary(o: ObservedActions) {
  return {
    commands: o.commands.length + o.moreCommands,
    failed: o.commands.filter((c) => !c.ok).length,
    tools: o.tools,
    ran: o.commands.slice(0, 12).map((c) => ({ command: c.command.slice(0, 160), ok: c.ok })),
  };
}

const ACTION = {
  retry: 'retry',
  pass: 'accept',
  reopen: 'recheck',
  replan: 'replan',
  escalate: 'escalate',
  // Docs/decisions/0131: carried out as the checker or the checks again; the event says which (item_action).
  decide: 'retry',
  recheck: 'retry',
  prepare: 'retry',
} as const;

/** Writes the C rule's decision (no task) and moves the work item, with the owners for C2, in one transaction. */
export async function applyItemCheck(
  ctx: AppContext,
  item: WorkItemRow,
  initialOutcome: ItemCheckOutcome,
  at: {
    round: number;
    runId: string | null;
    judgmentId: string | null;
    routed: Array<{ owner: string; ownerId: string }>;
    criteria: Array<{ id: string; text: string }>;
    /** Docs/decisions/0131: what the supervisor decides from when the rules leave it to the supervisor (C5). */
    facts?: ItemFactsInput;
  },
): Promise<void> {
  let outcome = initialOutcome;
  let runId = at.runId;
  let routed = at.routed;
  if (outcome.action === 'decide') {
    const decided = await superviseItem(ctx, item, outcome, {
      round: at.round,
      facts: at.facts ?? { reason: outcome.reason, checksOk: false },
    });
    outcome = decided.outcome;
    runId = decided.runId ?? runId;
    routed = [...routed, ...decided.routed];
  }
  const applied = await withTx(ctx.database.pool, async (tx) => {
    const [current] = await tx.db
      .select({ state: workItems.state })
      .from(workItems)
      .where(eq(workItems.id, item.id))
      .for('update');
    if (current?.state !== 'accepting') return false;
    if (outcome.action !== 'reopen') await unrouteRound(tx.db, item.id, at.round);
    if (outcome.rule === 'C0' && outcome.action === 'retry') {
      const [previous] = await tx.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.workItemId, item.id), isNull(decisions.taskId)))
        .orderBy(desc(decisions.createdAt), desc(decisions.id))
        .limit(1);
      if (previous?.ruleId === 'C0' && previous.action === 'retry' && previous.reason === outcome.reason)
        outcome = {
          rule: 'C4',
          action: 'escalate',
          reason: `The checker repeated the same failure after recovery: ${outcome.reason} Inspect the saved invocation evidence and repair the environment or report before retrying.`,
        };
    }
    await tx.db.insert(decisions).values({
      id: newId(),
      workItemId: item.id,
      taskId: null,
      cycle: at.round,
      action: ACTION[outcome.action],
      ruleId: outcome.rule,
      reason: outcome.reason,
      judgmentId: at.judgmentId,
      runId,
      decidedBy: outcome.rule === 'C5' ? 'supervisor' : 'rule',
    });
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'decision.created',
      data: {
        action: ACTION[outcome.action],
        rule: outcome.rule,
        reason: outcome.reason,
        owners: outcome.owners,
        item_action: outcome.action,
        ...(outcome.instructions ? { instructions: outcome.instructions } : {}),
      },
    });
    switch (outcome.action) {
      case 'retry':
      case 'recheck':
        await ctx.engine.workItem(item.id, { type: 'check.retry' }, { tx });
        break;
      case 'prepare':
        await ctx.engine.workItem(item.id, { type: 'check.prepare' }, { tx });
        break;
      case 'decide':
        throw new Error('an item decision left to the supervisor was not decided');
      case 'reopen': {
        const owners = outcome.owners ?? [];
        const ids = [...new Set(routed.filter((f) => owners.includes(f.owner)).map((f) => f.ownerId))];
        // The item first, so the reopened owners are scheduled in an item that is in progress.
        await ctx.engine.workItem(item.id, { type: 'check.reopen', reason: outcome.reason }, { tx });
        for (const id of ids)
          if (!(await ctx.engine.task(id, { type: 'findings.reopen' }, { tx, data: { by: 'checker' } })))
            throw new Error(`C2: task ${id} could not be reopened`);
        break;
      }
      case 'replan':
        await ctx.engine.workItem(item.id, { type: 'check.replan', note: outcome.reason }, { tx });
        break;
      case 'escalate':
        await ctx.engine.workItem(item.id, { type: 'integration.failed', reason: outcome.reason }, { tx });
        break;
      case 'pass':
        break;
    }
    return true;
  });
  if (!applied) return;
  if (outcome.action === 'pass') {
    const byId = new Map(at.criteria.map((c) => [c.id, c]));
    byId.set(REPORT_CONSISTENT, { id: REPORT_CONSISTENT, text: REPORT_CONSISTENT_TEXT });
    await markReady(
      ctx,
      item,
      (outcome.uncertain ?? []).map((id) => byId.get(id) ?? { id, text: id }),
    );
  }
  ctx.notify();
}
