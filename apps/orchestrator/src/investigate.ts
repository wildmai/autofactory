// Docs/decisions/0067: the supervisor never runs a command itself. When it needs one run or a fact found, it names a
// worker role and a request; the factory has that agent do it in a throwaway worktree and asks the supervisor again
// with the agent's report.
import { commandChecks } from '@factory/checks';
import { type WorkReport, getSchema } from '@factory/contracts';
import { events, and, appendEvent, eq, newId, runs, sql } from '@factory/db';
import { type WorkItemRow, compileInvestigationPrompt } from '@factory/engine';
import { throttleEvents } from '@factory/harness';
import { currentRoleVersion, parseRoleSpec, resolveRole, tierModel } from '@factory/registry';
import {
  type AppContext,
  type ProjectRow,
  configOf,
  logAgentEvents,
  noteUsageLimit,
  roleUnavailable,
  sandboxFor,
  storeRunLog,
} from './context';
import { peopleComments } from './conversation';
import { agentEnv } from './jobs/work';
import { hash } from './outbox';
import { costObservationFields, refreshSpent, runCostObservation } from './spend';
import { assertNotLimited, throwIfLimited } from './usage-limit';

/** The role asked when the supervisor names none, or one that cannot investigate. */
export const DEFAULT_INVESTIGATOR = 'tester';

export type Investigation = {
  role: string;
  request: string;
  /** The actual invocation outcome; cost references never skip investigations (0108). */
  status: string;
  /** The agent's answer and evidence, as the supervisor reads it. */
  answer: string;
  runId: string | null;
  costUsd: number;
};

/** A worker role that can run commands: published, a worker, and available on this host; else the tester. */
async function investigator(ctx: AppContext, wanted: string | null): Promise<string> {
  if (!wanted) return DEFAULT_INVESTIGATOR;
  const row = await currentRoleVersion(ctx.db, wanted);
  if (!row) return DEFAULT_INVESTIGATOR;
  const spec = parseRoleSpec(row.spec);
  if (spec.group !== 'worker' || spec.id === 'checker' || roleUnavailable(ctx, spec))
    return DEFAULT_INVESTIGATOR;
  return spec.id;
}

/** The report as the supervisor reads it: the answer, the commands with their exit codes, and what was found. */
export function answerOf(report: WorkReport | null, status: string, error: string | null): string {
  if (!report) return `The agent could not answer (${status}${error ? `: ${error}` : ''}).`;
  const lines = [report.summary.trim()];
  if (report.commands_run.length)
    lines.push(
      `Commands: ${report.commands_run.map((c) => `\`${c.cmd}\` (exit ${c.exit_code ?? '?'})`).join(', ')}`,
    );
  for (const f of report.findings ?? [])
    lines.push(`Found: ${f.severity}: ${f.title} (${f.file}${f.line ? `:${f.line}` : ''})`);
  if (report.open_questions.length) lines.push(`Open: ${report.open_questions.join(' ')}`);
  return lines.join('\n');
}

export async function investigate(
  ctx: AppContext,
  a: {
    project: ProjectRow;
    item: WorkItemRow;
    role: string | null;
    request: string;
    /** The commit or branch to look at: the task's branch, the integration branch, or the default branch. */
    ref: string;
    purpose: string;
    /** Only repeated attempts to decide the same task cycle can reuse the probe. */
    decisionKey?: string;
    maxMinutes?: number;
    /**
     * Docs/decisions/0131: work in this existing checkout (the integration checkout, to prepare it) instead of a
     * throwaway worktree at `ref`; it is kept afterwards.
     */
    checkout?: string;
    /** The run's label in the ledger (default investigate). */
    label?: string;
  },
): Promise<Investigation> {
  const { project, item } = a;
  const config = configOf(project);
  const roleId = await investigator(ctx, a.role);
  const row = await currentRoleVersion(ctx.db, roleId);
  if (!row) throw new Error(`role ${roleId} has no published version`);
  const ws = await ctx.workspace(project);
  await ws.ensureRepo();
  const projectChecks = commandChecks(config.checks);
  const ref = a.decisionKey ? await ws.head(a.ref) : a.ref;
  const evidenceKey = a.decisionKey
    ? hash(JSON.stringify([a.decisionKey, ref, roleId, row.version, a.request.trim(), projectChecks]))
    : null;
  if (evidenceKey) {
    const [prior] = await ctx.db
      .select({ runId: runs.id, output: runs.output })
      .from(events)
      .innerJoin(runs, eq(runs.id, events.runId))
      .where(
        and(
          eq(events.workItemId, item.id),
          eq(events.type, 'run.started'),
          eq(runs.status, 'succeeded'),
          sql`${events.data}->>'evidence_key' = ${evidenceKey}`,
        ),
      )
      .limit(1);
    if (prior?.output)
      return {
        role: roleId,
        request: a.request,
        status: 'succeeded',
        answer: answerOf(prior.output as WorkReport, 'succeeded', null),
        runId: prior.runId,
        costUsd: 0,
      };
  }
  const resolved = resolveRole(row, {
    configDir: ctx.registry.configDir,
    repoDir: ws.repoDir,
    defaultModel: tierModel(config),
  });
  const cost = await runCostObservation(ctx.db, {
    roleId,
    roleCapUsd: resolved.budget.max_cost_usd,
    workItemId: item.id,
    taskId: null,
    projectId: project.id,
    timeZone: config.project.timezone,
    dailyUsd: config.budgets.daily_usd,
  });
  const role = { ...resolved, budget: { ...resolved.budget, max_cost_usd: cost.roleReferenceUsd } };
  // Docs/decisions/0076: the supervisor's job waits for the reset instead of an investigation that cannot run.
  assertNotLimited(ctx, role.harness);
  const runId = newId();
  const cwd = a.checkout ?? (await ws.investigationWorktree(item.externalKey, runId.slice(-12), ref));
  const label = a.label ?? 'investigate';
  const tracker = await ctx.trackers.forProject(project.id, item.provider as 'github' | 'linear');
  const comments = tracker
    ? ((await tracker.getIssue(item.externalId).catch(() => null))?.comments ?? [])
    : [];
  const prompt = compileInvestigationPrompt({
    workItemKey: item.externalKey,
    purpose: a.purpose,
    request: a.request,
    checks: projectChecks,
    issue: {
      key: item.externalKey,
      title: item.title,
      body: item.body,
      comments: await peopleComments(ctx.db, item.id, comments),
    },
  });
  await ctx.db.insert(runs).values({
    id: runId,
    workItemId: item.id,
    kind: 'worker',
    roleId: role.id,
    roleVersion: role.version,
    harness: role.harness,
    harnessVersion: ctx.harnessVersions[role.harness] ?? 'unknown',
    argv: [],
    status: 'running',
    startedAt: new Date(),
  });
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    runId,
    type: 'run.started',
    data: {
      role: role.id,
      kind: 'worker',
      label,
      request: a.request,
      ...(evidenceKey ? { evidence_key: evidenceKey, commit: ref } : {}),
    },
  });
  ctx.notify();
  const log = ctx.logger.child({ project: project.slug, work_item: item.id, job: 'investigate' });
  log.info(
    {
      run: runId,
      role: role.id,
      ref: a.ref,
      request: a.request.slice(0, 300),
      ...costObservationFields(cost),
    },
    'investigation started for the supervisor',
  );
  const controller = ctx.runs.register(runId, item.id, null, role.harness);
  const publish = logAgentEvents(
    log,
    runId,
    throttleEvents((e) => {
      storeRunLog(ctx, { projectId: project.id, workItemId: item.id, runId, type: 'run.log', data: e });
    }),
  );
  try {
    const r = await ctx.harnesses[role.harness].run(
      {
        runId,
        projectSlug: project.slug,
        cwd,
        role,
        prompt,
        outputSchema: getSchema('work_report'),
        timeoutMs:
          Math.min(
            role.budget.max_minutes,
            config.budgets.task_wall_clock_minutes,
            a.maxMinutes ?? (a.decisionKey ? 5 : Number.POSITIVE_INFINITY),
          ) * 60_000,
        env: agentEnv(ctx, config),
        checkCommands: projectChecks.map((c) => c.command),
        fullTestCommand: projectChecks.find((c) => c.name === 'test')?.command,
        container: sandboxFor(ctx.env, config, role),
      },
      publish,
      controller.signal,
    );
    noteUsageLimit(ctx, role.harness, r);
    const status = r.error === 'cancelled' ? 'cancelled' : r.status;
    await ctx.db
      .update(runs)
      .set({
        status,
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
        },
        transcriptPath: r.transcriptPath,
        argv: r.argv,
        output: r.output as object | null,
        outputValid: r.status === 'succeeded',
        error: r.error ?? (r.validationErrors.length ? r.validationErrors.join('; ') : null),
      })
      .where(eq(runs.id, runId));
    await refreshSpent(ctx.db, item.id);
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      runId,
      type: 'run.finished',
      data: {
        status,
        cost_usd: r.usage.costUsd,
        error: r.error,
        label,
        wrap_up: r.wrapUp ?? null,
      },
    });
    log.info({ run: runId, status, cost_usd: r.usage.costUsd }, 'investigation finished');
    ctx.notify();
    throwIfLimited(ctx, role.harness, r);
    const report = r.status === 'succeeded' ? (r.output as WorkReport) : null;
    return {
      role: role.id,
      request: a.request,
      status,
      answer: answerOf(report, status, r.error),
      runId,
      costUsd: r.usage.costUsd,
    };
  } finally {
    ctx.runs.release(runId);
    if (!a.checkout) await ws.removeWorktree(cwd).catch(() => {});
  }
}

/** The supervisor's follow-up briefing section: every investigation it asked for in this decision, with the answers. */
export function investigationsSection(done: Investigation[], canAskMore: boolean): string {
  const parts = done.map(
    (x, n) => `### ${n + 1}. ${x.role}: ${x.request.trim()}\n\nStatus: ${x.status}\n\n${x.answer}`,
  );
  return [
    '## Investigations you asked for',
    'Agents ran these for you. Their answers are below; build on them, do not ask for the same again.',
    ...parts,
    canAskMore
      ? 'Decide now unless a different fact is still missing.'
      : 'No further investigation is available for this decision. Decide with what you have and set investigate to null.',
  ].join('\n\n');
}
