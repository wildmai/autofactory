import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  type CheckOutcome,
  type CommandCheck,
  allRequiredOk,
  commandChecks,
  pathViolations,
  runChecks,
} from '@factory/checks';
import {
  type Plan,
  type Review,
  type WorkReport,
  dereference,
  getSchema,
  reviewOutputErrors,
  validateAgainst,
} from '@factory/contracts';
import { events, and, appendEvent, asc, eq, inArray, newId, runs, sql, tasks } from '@factory/db';
import { type TaskRow, type WorkItemRow, fenceUntrusted, newNonce, reproduceTaskKeys } from '@factory/engine';
import {
  type HarnessEvent,
  type RunRequest,
  type RunResult,
  type Usage,
  secretValues,
} from '@factory/harness';
import { diffExcerpt } from '@factory/workspace';
import { checkCacheFor } from '../check-cache';
import { type AppContext, type ProjectRow, loadProject } from '../context';
import { checkEnv } from '../env';
import { projectPath } from '../project-dir';
import { refreshSpent } from '../spend';
import { taskMemory } from '../task-memory';
import { type CommandObservation, commandEvidence } from './command-evidence';
import { FIRST_OUTPUT_MS, firstOutputCheck } from './first-output';

type VerifiedStep = {
  key: string;
  commit: string;
  report: WorkReport | Review;
  checks: unknown;
  review: Review;
};
type SavedPlan = { signature: string; cycle: number; plan: Plan; strategy?: 'agent' };
const git = promisify(execFile);
const STEP_MS = 12 * 60_000;
export const TODO_INVALID = 'task_todo_invalid';
export const TODO_BLOCKED = 'task_todo_blocked';

/** One executable turn may finish the assignment or choose a persistent execution plan. */
export function taskExecutionSchema(report: Record<string, unknown>) {
  const plan = getSchema('plan');
  plan.properties = {
    ...(plan.properties as Record<string, unknown>),
    no_change: { type: 'null' },
    investigate: { type: 'null' },
  };
  return {
    title: 'TaskExecution',
    type: 'object',
    additionalProperties: false,
    required: ['result'],
    properties: { result: { anyOf: [dereference(report), dereference(plan)] } },
  };
}

function scopedTodoPath(path: string, parent: string[]): boolean {
  if (parent.includes(path)) return true;
  if (
    !parent.length ||
    /^(?:[\\/]|[A-Za-z]:)/.test(path) ||
    path.includes('\\') ||
    path.split('/').includes('..')
  )
    return false;
  const literal = (value: string) => !/[*?\[\]{}()!]/.test(value);
  if (literal(path)) return pathViolations([path], parent, []).length === 0;
  if (!path.endsWith('/**')) return false;
  const root = path.slice(0, -3);
  return (
    literal(root) &&
    parent.some((pattern) => {
      if (pattern === '**') return true;
      if (!pattern.endsWith('/**')) return false;
      const base = pattern.slice(0, -3);
      return literal(base) && (root === base || root.startsWith(`${base}/`));
    })
  );
}

export function stepReportErrors(
  report: WorkReport,
  criteria: Array<{ id: string }>,
  factoryCriteria?: ReadonlySet<string>,
): string[] {
  // A step may refine one parent ID into several distinct criteria. Each one needs a claim.
  const evidenced = report.acceptance.filter((claim) => claim.met && claim.evidence.trim());
  const missing = criteria.filter(({ id }) => {
    if (factoryCriteria?.has(id)) return false;
    const index = evidenced.findIndex((claim) => claim.id === id);
    if (index < 0) return true;
    evidenced.splice(index, 1);
    return false;
  });
  const complete = !missing.length;
  const unknown = report.acceptance.filter(
    (claim) => !criteria.some((criterion) => criterion.id === claim.id),
  );
  if (unknown.length)
    return [
      `Keep the original criterion IDs exactly. Allowed IDs: ${JSON.stringify([...new Set(criteria.map((c) => c.id))])}. Unknown IDs: ${JSON.stringify(unknown.map((c) => c.id))}. When criteria share an ID, repeat that original ID in separate claims, one per criterion.`,
    ];
  if (complete && (report.status === 'done' ? report.wait !== null : !factoryCriteria?.size))
    return [
      'All current-step criteria have evidence. Report this step as done with wait null; later TODOs are not an external wait.',
    ];
  if (report.status === 'done' && !complete)
    return [
      `A done report needs evidence for every current-step criterion. Missing evidenced claims in criterion order: ${JSON.stringify(missing.map((c) => c.id))}. Repeat shared IDs in separate claims. Report the actual missing evidence without inventing results.`,
    ];
  return [];
}

export type FactoryCriterion = Pick<CommandCheck, 'name' | 'command'> & { id: string };

/** A literal command-only criterion can use a configured required check as its evidence. */
export function factoryCriteriaFor(
  criteria: Plan['tasks'][number]['acceptance'],
  checks: CommandCheck[],
): FactoryCriterion[] {
  return criteria.flatMap((criterion) => {
    if (criterion.verify !== 'command' || criteria.filter((entry) => entry.id === criterion.id).length !== 1)
      return [];
    const check = checks.find(
      (entry) =>
        entry.required &&
        criterion.text.trim() === `\`${entry.command}\`` &&
        checks.filter((other) => other.name === entry.name).length === 1,
    );
    return check ? [{ id: criterion.id, name: check.name, command: check.command }] : [];
  });
}

export async function taskTodoCheck(ctx: AppContext, task: TaskRow): Promise<CheckOutcome | null> {
  const ledger = await ctx.db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, task.id),
        inArray(events.type, ['task.todo.planned', 'task.todo.verified', 'task.execution.direct']),
      ),
    )
    .orderBy(asc(events.id));
  const planned = ledger.findLast(
    (event) =>
      event.type === 'task.todo.planned' &&
      (event.data as SavedPlan).cycle === task.cycle &&
      (event.data as SavedPlan).strategy === 'agent',
  );
  if (!planned) return null;
  if (
    ledger.some(
      (event) =>
        event.type === 'task.execution.direct' &&
        event.id > planned.id &&
        (event.data as { cycle: number }).cycle === task.cycle,
    )
  )
    return null;
  const plan = (planned.data as SavedPlan).plan;
  const verified = new Set(
    ledger
      .filter((event) => event.id > planned.id && event.type === 'task.todo.verified')
      .map((event) => (event.data as VerifiedStep).key),
  );
  const remaining = plan.tasks.filter((step) => !verified.has(step.key));
  return {
    name: 'task_todos',
    ok: remaining.length === 0,
    required: true,
    summary: remaining.length
      ? `TODO evidence still missing for ${remaining.map((step) => step.key).join(', ')}.`
      : `All ${plan.tasks.length} TODO steps have verified evidence.`,
    detail: {
      remaining: remaining.map((step) => step.key),
      verified: plan.tasks.filter((step) => verified.has(step.key)).map((step) => step.key),
      current: remaining[0] ?? null,
    },
    logPath: null,
  };
}

export function todoErrors(
  plan: Plan,
  task: Pick<TaskRow, 'roleId' | 'acceptance' | 'allowedPaths'>,
): string[] {
  const errors: string[] = [];
  const criteria = task.acceptance as Array<{ id: string }>;
  const required = new Set(criteria.map((c) => c.id));
  const covered = new Set<string>();
  const seen = new Set<string>();
  if (plan.no_change !== null || plan.investigate !== null || !plan.tasks.length)
    errors.push('Return executable TODO steps with no_change and investigate set to null.');
  for (const step of plan.tasks) {
    if (!step.key.trim() || seen.has(step.key)) errors.push(`Duplicate or empty step key ${step.key}.`);
    if (step.depends_on.some((key) => !seen.has(key)))
      errors.push(`${step.key} has a dependency that is not an earlier step.`);
    if (step.role !== task.roleId || step.harness !== null)
      errors.push(`${step.key} must use the parent role with harness null.`);
    if (!step.goal.trim() || !step.acceptance.length || step.estimate_minutes <= 0)
      errors.push(`${step.key} needs an objective, criteria and a positive time estimate.`);
    if (step.allowed_paths.some((path) => !scopedTodoPath(path, task.allowedPaths)))
      errors.push(
        `${step.key} paths must stay within the parent's allowed paths. Use parent patterns, contained files or simple subtrees, or [] for read-only.`,
      );
    for (const criterion of step.acceptance) {
      if (!required.has(criterion.id)) errors.push(`${step.key} has unknown acceptance ID ${criterion.id}.`);
      if (!criterion.text.trim()) errors.push(`${step.key} has an empty verification criterion.`);
      covered.add(criterion.id);
    }
    seen.add(step.key);
  }
  for (const id of required) if (!covered.has(id)) errors.push(`Missing acceptance coverage for ${id}.`);
  return errors;
}

/** Execute directly or follow the agent's chosen plan with persistent verified checkpoints. */
export async function runTaskTodos(
  ctx: AppContext,
  task: TaskRow,
  item: WorkItemRow,
  project: ProjectRow,
  req: RunRequest,
  publish: (event: HarnessEvent) => void,
  signal: AbortSignal,
  executionBriefing: (step: Plan['tasks'][number]) => string,
): Promise<RunResult> {
  const adapter = ctx.harnesses[task.harness];
  const secrets = secretValues(req.env ?? {});
  const { config } = await loadProject(ctx.db, item.projectId);
  const ws = await ctx.workspace(project);
  const deadline = Date.now() + req.timeoutMs;
  const signature = createHash('sha256')
    .update(JSON.stringify([task.planId, task.roleId, task.roleVersion, task.acceptance, task.allowedPaths]))
    .digest('hex');
  const log = async (type: string, data: object) => {
    const event = await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      taskId: task.id,
      runId: req.runId,
      type,
      data: { cycle: task.cycle, strategy: 'agent', ...data },
    });
    if (['task.todo.planned', 'task.todo.started', 'task.todo.verified', 'task.todo.blocked'].includes(type))
      await taskMemory(ctx, { taskId: task.id, workItemId: item.id });
    return event;
  };
  const rows = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.taskId, task.id), eq(events.type, 'task.todo.planned')))
    .orderBy(asc(events.id));
  const saved = rows.at(-1);
  const state = saved?.data as SavedPlan | undefined;
  let plan =
    state?.signature === signature &&
    state.cycle === task.cycle &&
    (state.strategy === 'agent' || req.approvals)
      ? state.plan
      : null;
  const verified: VerifiedStep[] =
    saved && plan
      ? (
          await ctx.db
            .select()
            .from(events)
            .where(and(eq(events.taskId, task.id), eq(events.type, 'task.todo.verified')))
            .orderBy(asc(events.id))
        )
          .filter((event) => event.id > saved.id && (event.data as { cycle: number }).cycle === task.cycle)
          .map((event) => event.data as VerifiedStep)
      : [];
  // Rework revalidates every step. Retry in the same cycle can use committed checkpoints still in this branch.
  for (const step of verified) {
    try {
      await git('git', ['merge-base', '--is-ancestor', step.commit, 'HEAD'], { cwd: req.cwd });
    } catch {
      plan = null;
      verified.length = 0;
      break;
    }
  }
  let last: RunResult | undefined;
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, costSource: 'reported' };
  const transcriptDir = projectPath(ctx, project, 'runs', req.runId);
  mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = join(transcriptDir, 'transcript.jsonl');
  const argv: string[] = [];
  const failure = (error: string | null, output: unknown = null): RunResult => ({
    status: 'failed',
    error,
    output,
    usage: { ...usage },
    argv,
    exitCode: last?.exitCode ?? null,
    sessionId: null,
    validationErrors: [],
    transcriptPath,
  });
  const inactiveFailure = (output: unknown = null): RunResult => {
    const timedOut = !signal.aborted && Date.now() >= deadline;
    return {
      ...failure(
        timedOut ? 'invocation_timeout' : signal.aborted ? 'cancelled' : 'work_item_inactive',
        output,
      ),
      status: timedOut ? 'timeout' : 'failed',
    };
  };
  const stillRunning = async () => {
    if (signal.aborted) return false;
    const row = await ctx.db.execute<{ state: string }>(
      sql`select state from work_items where id = ${item.id}`,
    );
    return row.rows[0]?.state === 'in_progress' && Date.now() < deadline;
  };
  const taskRows = await ctx.db
    .select({ key: tasks.key, role: tasks.roleId, depends_on: tasks.dependsOn })
    .from(tasks)
    .where(eq(tasks.planId, task.planId));
  const reproduces = reproduceTaskKeys(item.kind, taskRows).has(task.key);
  const factoryChecks =
    req.role.outputSchema === 'work_report'
      ? factoryCriteriaFor(
          task.acceptance as Plan['tasks'][number]['acceptance'],
          commandChecks(config.checks).filter(
            (check) => req.checkCommands?.includes(check.command) && !(reproduces && check.name === 'test'),
          ),
        )
      : [];
  const factoryCriteria = new Set(factoryChecks.map((check) => check.id));
  const invoke = async (
    prompt: string,
    schema: object,
    reportOnly: boolean,
    minutes: number,
    resume = false,
    validateOutput?: RunRequest['validateOutput'],
    step?: Plan['tasks'][number],
  ): Promise<RunResult> => {
    if (!(await stillRunning())) return inactiveFailure();
    const timeoutMs = Math.max(1, Math.min(deadline - Date.now(), minutes * 60_000));
    const afterMs = Math.min(FIRST_OUTPUT_MS, Math.floor(timeoutMs / 2));
    const evidenceCommands = step?.acceptance
      .filter((c) => c.verify === 'command')
      .flatMap((c) => Array.from(c.text.matchAll(/`([^`\n]+)`/g), (match) => match[1]!));
    const firstOutput =
      step &&
      !reportOnly &&
      req.role.outputSchema === 'work_report' &&
      (step.allowed_paths.length || evidenceCommands?.length)
        ? {
            ...(step.allowed_paths.length
              ? await firstOutputCheck(req.cwd, step.allowed_paths, config.policies.forbidden_paths, afterMs)
              : { afterMs, hasChanged: async () => false }),
            evidenceCommands,
          }
        : undefined;
    const outputSchema = structuredClone(schema) as Record<string, unknown>;
    if (step && outputSchema.title === 'WorkReport') {
      const properties = outputSchema.properties as Record<string, unknown>;
      const acceptance = properties.acceptance as Record<string, unknown>;
      const entries = acceptance.items as Record<string, unknown>;
      entries.properties = {
        ...(entries.properties as Record<string, unknown>),
        id: { type: 'string', enum: [...new Set(step.acceptance.map((c) => c.id))] },
      };
      acceptance.description =
        'Use the original criterion IDs exactly. For repeated IDs, provide one separate claim for each criterion, in criterion order. For an unmet criterion use met false with the missing evidence.';
    }
    const memory = await taskMemory(ctx, { taskId: task.id, workItemId: item.id });
    const entry = [
      `Candidate working directory ${req.cwd}. Resolve repository-relative paths from this directory.`,
      `Invocation time limit ${Math.floor(timeoutMs / 1000)} seconds, including the final report.`,
      ...(firstOutput
        ? [
            `First output checkpoint after ${Math.floor(firstOutput.afterMs / 1000)} seconds requires an observable change within the current step's allowed paths or an observed criterion command.`,
            ...(step!.allowed_paths.length &&
            step!.acceptance.some((criterion) => criterion.verify === 'test')
              ? [
                  'Start with the smallest relevant behavior test, then implement and verify that behavior before broadening the investigation.',
                ]
              : []),
          ]
        : []),
    ].join('\n');
    const scope = createHash('sha256')
      .update(
        JSON.stringify([
          outputSchema,
          step && {
            key: step.key,
            goal: step.goal,
            acceptance: step.acceptance.map((criterion) => [criterion.id, criterion.text, criterion.verify]),
            allowedPaths: step.allowed_paths,
          },
        ]),
      )
      .digest('hex');
    const previous =
      !reportOnly && !resume
        ? (
            await ctx.db.execute<{ session: string; cost: number }>(sql`
          select data->>'sessionId' as session, (data->>'sessionCostUsd')::float as cost
          from events where task_id=${task.id} and type='task.todo.invocation'
            and data->>'signature'=${signature} and data->>'scope'=${scope}
            and data->>'reportOnly'='false' and data->>'sessionId' is not null
          order by id desc limit 1`)
          ).rows[0]
        : undefined;
    const invocation: RunRequest = {
      ...req,
      runId: newId(),
      prompt: prompt
        ? [
            entry,
            prompt,
            ...(memory ? [evidence('Shared plan and execution memory', memory.briefing)] : []),
            ...(!reportOnly && memory?.checkpoint
              ? [evidence('Current TODO recovery checkpoint', memory.checkpoint)]
              : []),
          ].join('\n\n')
        : prompt,
      memoryDir: memory?.directory,
      outputSchema,
      validateOutput,
      reportScope:
        step && outputSchema.title !== 'TaskExecution'
          ? [
              'Return as soon as this step has evidence. Only the following current-step criteria determine this report. Later work belongs to separate invocations.',
              evidence(
                'Current TODO exit criteria',
                JSON.stringify({ key: step.key, criteria: step.acceptance }),
              ),
            ].join('\n')
          : undefined,
      resumeSessionId: resume ? req.resumeSessionId : previous?.session,
      resumeSessionCostUsd: resume ? req.resumeSessionCostUsd : previous?.cost,
      approvals: resume ? req.approvals : undefined,
      canDefer: !reportOnly && req.canDefer,
      briefingOnly: reportOnly,
      firstOutput,
      timeoutMs,
      role: {
        ...req.role,
        ...(reportOnly ? { effort: 'medium' as const } : {}),
      },
    };
    let result = await adapter.run(invocation, publish, signal);
    if (
      previous &&
      result.status === 'failed' &&
      !signal.aborted &&
      result.usage.costUsd === 0 &&
      result.usage.inputTokens === 0 &&
      result.usage.outputTokens === 0 &&
      /no (?:conversation|session|thread).*found|(?:conversation|session|thread).*not found/i.test(
        result.error ?? '',
      ) &&
      (await stillRunning())
    ) {
      await log('task.execution.session_unavailable', {
        sessionId: previous.session,
        error: result.error,
        transcript: result.transcriptPath,
      });
      result = await adapter.run(
        {
          ...invocation,
          runId: newId(),
          resumeSessionId: undefined,
          resumeSessionCostUsd: undefined,
          timeoutMs: Math.max(1, Math.min(timeoutMs, deadline - Date.now())),
        },
        publish,
        signal,
      );
    }
    last = result;
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    usage.costUsd += result.usage.costUsd;
    if (result.usage.incomplete) usage.incomplete = true;
    usage.costKnown = (usage.costKnown ?? true) && result.usage.costKnown === true;
    if (result.usage.costSource === 'estimated') usage.costSource = 'estimated';
    usage.sessionCostUsd = result.usage.sessionCostUsd;
    argv.push(...result.argv);
    if (result.transcriptPath) {
      try {
        appendFileSync(transcriptPath, readFileSync(result.transcriptPath));
      } catch (err) {
        ctx.logger.warn({ err, task: task.id }, 'could not append the TODO transcript');
      }
    }
    await ctx.db
      .update(runs)
      .set({
        usage: {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cost_usd: usage.costUsd,
          cost_source: usage.costSource,
          cost_known: usage.costKnown,
          ...(usage.incomplete ? { incomplete: true } : {}),
        },
        transcriptPath,
      })
      .where(eq(runs.id, req.runId));
    await log('task.todo.invocation', {
      key: step?.key,
      status: result.status,
      error: result.error,
      usage: result.usage,
      transcript: result.transcriptPath,
      reportOnly,
      signature,
      scope,
      sessionId: result.sessionId,
      sessionCostUsd: result.usage.sessionCostUsd ?? result.usage.costUsd,
    });
    await refreshSpent(ctx.db, item.id);
    return result;
  };
  const evidence = (title: string, body: string) =>
    fenceUntrusted({ key: task.key, title, body, comments: [] }, newNonce());
  // An approval can hold the initial execution turn before it has chosen a plan.
  const initial: RunResult | null = !plan
    ? await invoke(
        req.approvals
          ? ''
          : [
              `Mode: task execution ${task.key}`,
              req.prompt,
              ...(factoryChecks.length
                ? [
                    'If you deliver directly, Factory will verify these command-only criteria on your committed candidate. Omit these claims from your report. Provide evidence for all other criteria. For an ordered Plan, include the original criteria unchanged.',
                    ...factoryChecks.map((check) => `- ${check.id}: ${check.name}`),
                  ]
                : []),
              'Choose how to reach the assigned outcome using your role instructions and user-provided skills. For a bounded task, do the work now and return its report inside result. No TODO or separate planning turn is required. If persistent checkpoints would help, return a complete ordered Plan inside result instead. Plan only as much as the objective needs; steps describe outcomes and verification, leaving implementation choices to the executing agent. A plan must retain the original acceptance IDs and scope, use this role with harness null, and set no_change and investigate to null.',
            ].join('\n\n'),
        taskExecutionSchema(req.outputSchema as Record<string, unknown>),
        false,
        req.timeoutMs / 60_000,
        !!req.approvals,
        (output) => {
          const value = (output as { result: unknown }).result;
          if (!validateAgainst(req.outputSchema, value).ok) return [];
          return req.role.outputSchema === 'review'
            ? reviewOutputErrors(value as Review)
            : stepReportErrors(
                value as WorkReport,
                task.acceptance as Array<{ id: string }>,
                factoryCriteria,
              );
        },
        {
          key: task.key,
          title: task.title,
          goal: task.title,
          role: task.roleId,
          harness: null,
          depends_on: [],
          allowed_paths: task.allowedPaths,
          acceptance: task.acceptance as Plan['tasks'][number]['acceptance'],
          estimate_minutes: req.timeoutMs / 60_000,
        },
      )
    : null;
  if (initial) {
    if (initial.status !== 'succeeded') return { ...initial, usage, argv, transcriptPath };
    const output = (initial.output as { result: unknown }).result;
    if (validateAgainst(req.outputSchema, output).ok) {
      await log('task.execution.direct', {
        status: initial.status,
        ...(factoryChecks.length ? { factoryChecks } : {}),
      });
      return { ...initial, output, usage, argv, transcriptPath };
    }
    if (initial.firstOutputMissing)
      return {
        ...initial,
        status: 'failed',
        error: 'first_output_missing',
        output: null,
        usage,
        argv,
        transcriptPath,
      };
    initial.output = output;
  }
  const resumedPlan = plan && saved ? saved : null;
  if (!plan) {
    const todoSchema = getSchema('plan');
    todoSchema.properties = {
      ...(todoSchema.properties as Record<string, unknown>),
      no_change: { type: 'null' },
      investigate: { type: 'null' },
    };
    let feedback: { proposed: unknown; errors: string[]; review?: Review | null } | null = null;
    const failures = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      const result: RunResult =
        attempt === 0 && initial
          ? initial
          : await invoke(
              [
                `Mode: task TODO plan ${task.key}`,
                'Correct the chosen Plan within the original objective, scope and time allocation. Use the parent role, harness null, original acceptance IDs, and permitted paths. Cover every criterion with outcome-based steps and observable verification. Dependencies refer only to earlier steps. Set no_change and investigate to null. This correction turn has no tools.',
                'Exit gate: structural validation and independent semantic review must both pass before any execution. Required probes belong in executable steps with a blocking question and observable exit condition. Preserve the original requirements and do not hide unresolved conflicts.',
                evidence('Parent task and feedback', req.prompt),
                ...(feedback
                  ? [
                      'Correct the rejected execution plan. Address every validation error and review finding below. Preserve valid steps and their evidence requirements. Return the complete corrected plan; do not implement or delegate.',
                      evidence('Rejected plan and exit-gate feedback', JSON.stringify(feedback)),
                    ]
                  : []),
              ].join('\n\n'),
              todoSchema,
              true,
              3,
            );
      if (result.status !== 'succeeded') return { ...result, usage, argv, transcriptPath };
      const validation = validateAgainst(todoSchema, result.output);
      const errors = validation.ok ? todoErrors(result.output as Plan, task) : validation.errors;
      if (
        validation.ok &&
        (result.output as Plan).tasks.reduce((sum, step) => sum + step.estimate_minutes, 0) * 60_000 >
          req.timeoutMs
      )
        errors.push('TODO estimates exceed the task time allocation. Reduce scope or request a task replan.');
      let review: Review | null = null;
      if (!errors.length) {
        const approval = await invoke(
          [
            'Mode: task TODO plan verification',
            'Entry gate: the proposed plan has passed structural validation. Review it using the Review schema. Exit gate: its steps collectively satisfy every original acceptance criterion without weakening it. Independent behaviors need independently verifiable outputs, ordered dependencies, and feasible scope. Investigation steps must name a blocking question and an exit condition. Repeated generic reading, placeholders, and mapping IDs without covering their actual requirements must receive request_changes with actionable findings. A small task can have one step.',
            'Apply the original requirements as a sufficient completion standard. Block only a concrete requirement gap, contradiction or unexecutable dependency, and put its source, counterexample and correction in findings. Do not invent requirements or claim an unseen contract clause. A bounded probe may establish a missing fact before implementation; the plan need not contain the implementation itself. Optional improvements are minor findings. Preserve previously resolved decisions unless new evidence contradicts them.',
            evidence('Parent assignment', req.prompt),
            evidence('Proposed execution plan', JSON.stringify(result.output)),
          ].join('\n\n'),
          getSchema('review'),
          true,
          3,
        );
        if (approval.status !== 'succeeded') return { ...approval, usage, argv, transcriptPath };
        review = approval.output as Review;
        if (
          review.verdict !== 'approve' ||
          !review.summary.trim() ||
          review.findings.some((finding) => finding.severity !== 'minor')
        )
          errors.push(review.summary || 'Missing plan review');
      }
      if (!errors.length) {
        plan = result.output as Plan;
        await log('task.todo.planned', { signature, plan, strategy: 'agent' });
        break;
      }
      feedback = { proposed: result.output, errors, review };
      const fingerprint = createHash('sha256').update(JSON.stringify(feedback)).digest('hex');
      const repeated = failures.has(fingerprint);
      failures.add(fingerprint);
      const correcting = !repeated && attempt < 2;
      await log('task.todo.rejected', { ...feedback, attempt, correcting, repeated });
      ctx.notify();
      if (!correcting) return failure(`${TODO_INVALID}: ${errors.join(' ')}`, { errors, review });
    }
  }
  if (!plan) return failure(`${TODO_INVALID}: No verified execution plan.`);
  for (const step of plan.tasks) {
    if (verified.some((done) => done.key === step.key)) continue;
    if (!(await stillRunning())) return inactiveFailure();
    const starts = resumedPlan
      ? (
          await ctx.db.execute<{
            base: string;
            output: unknown;
            error: string | null;
            transcript: string | null;
            run_id: string;
          }>(sql`
      select e.data->>'base' as base, e.run_id, r.error,
        case when not exists (select 1 from events n where n.run_id=e.run_id and n.type='task.todo.started' and n.id>e.id)
          then r.output end as output,
        (select i.data->>'transcript' from events i where i.run_id=e.run_id and i.id>e.id
          and i.type='task.todo.invocation' and i.data->>'reportOnly'='false'
          order by i.id desc limit 1) as transcript
      from events e left join runs r on r.id=e.run_id
      where e.task_id=${task.id} and e.id>${resumedPlan.id} and e.type='task.todo.started'
        and e.data->>'cycle'=${String(task.cycle)} and e.data->>'key'=${step.key}
      order by e.id desc`)
        ).rows
      : [];
    const base = starts[0]?.base ?? (await git('git', ['rev-parse', 'HEAD'], { cwd: req.cwd })).stdout.trim();
    const candidateEvent =
      starts.length && resumedPlan && !req.approvals
        ? (
            await ctx.db.execute<{
              type: string;
              data: { commit?: string; report?: WorkReport | Review; observations?: CommandObservation[] };
            }>(sql`
      select type,data from events where task_id=${task.id} and id>${resumedPlan.id}
        and data->>'cycle'=${String(task.cycle)} and data->>'key'=${step.key}
        and type in ('task.todo.candidate','task.todo.blocked') order by id desc limit 1`)
          ).rows[0]
        : null;
    let pendingReview: WorkReport | Review | undefined;
    if (candidateEvent?.type === 'task.todo.candidate' && candidateEvent.data.report) {
      const head = (await git('git', ['rev-parse', 'HEAD'], { cwd: req.cwd })).stdout.trim();
      const dirty = (await git('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: req.cwd }))
        .stdout;
      if (
        !dirty &&
        head === candidateEvent.data.commit &&
        validateAgainst(req.outputSchema, candidateEvent.data.report).ok
      )
        pendingReview = candidateEvent.data.report;
    }
    await log('task.todo.started', { key: step.key, base });
    ctx.notify();
    let feedback: object | null = null;
    const valid = starts.filter(
      (start) => start.output && validateAgainst(req.outputSchema, start.output).ok,
    );
    const complete = valid.find(({ output }) => {
      const report = output as WorkReport | Review;
      return (
        'status' in report &&
        report.status === 'done' &&
        !stepReportErrors({ ...report, wait: null }, step.acceptance).length
      );
    });
    const prior = complete ?? valid[0];
    const latest = valid[0]?.output as WorkReport | Review | undefined;
    let observations: CommandObservation[] = pendingReview ? (candidateEvent?.data.observations ?? []) : [];
    if (prior) {
      const report = prior.output as WorkReport | Review;
      if (
        !pendingReview &&
        prior.transcript &&
        'commands_run' in report &&
        basename(prior.transcript) === 'transcript.jsonl' &&
        resolve(dirname(dirname(prior.transcript))) === resolve(projectPath(ctx, project, 'runs'))
      ) {
        observations = await commandEvidence(prior.transcript, report.commands_run, secrets);
      }
      feedback = {
        // A stronger older report can be incomplete or contradicted by a later attempt.
        latestAttempt:
          prior !== valid[0] && latest && 'status' in latest
            ? {
                status: latest.status,
                summary: latest.summary.slice(0, 700),
                wait: latest.wait,
                missing: latest.acceptance
                  .filter((c) => !c.met)
                  .map((c) => ({ ...c, evidence: c.evidence.slice(0, 700) })),
              }
            : undefined,
        previousUnverifiedReport:
          'acceptance' in report
            ? {
                acceptance: report.acceptance.filter((claim) =>
                  step.acceptance.some((criterion) => criterion.id === claim.id),
                ),
                files_changed: report.files_changed,
              }
            : report,
        workingTree: (
          await git('git', ['status', '--short', '--untracked-files=normal'], { cwd: req.cwd })
        ).stdout.slice(0, 2000),
        error: prior.error,
        historicalCommandResults: observations,
      };
    }
    // Recover a completed but invalid report once. Unchanged HEAD alone cannot attest to dependencies.
    let recovered: RunResult | undefined;
    if (
      !pendingReview &&
      !req.approvals &&
      observations.length &&
      complete &&
      (complete.output as WorkReport).wait &&
      resumedPlan &&
      !(await git('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: req.cwd })).stdout &&
      (await git('git', ['rev-parse', 'HEAD'], { cwd: req.cwd })).stdout.trim() === complete.base
    ) {
      const earlier =
        await ctx.db.execute(sql`select 1 from events where task_id=${task.id} and id>${resumedPlan.id}
        and type='task.todo.evidence_recovery' and data->>'key'=${step.key} and data->>'sourceRun'=${complete.run_id} limit 1`);
      if (!earlier.rows.length) {
        await log('task.todo.evidence_recovery', {
          key: step.key,
          sourceRun: complete.run_id,
          base: complete.base,
        });
        const result = await invoke(
          [
            'Mode: recover current TODO report from observed evidence',
            'No tools. Evaluate each criterion against the original command and its recorded output and account for any conflicting later observations. The candidate HEAD is unchanged. The successful exit of a compound command applies only to the whole command. Historical observations cannot establish facts that require fresh checks. Report done with wait null only when all criteria have evidence, otherwise partial with the specific gaps. Preserve any genuine external wait or blocker.',
            evidence(
              'Current step and historical evidence',
              JSON.stringify({ step, feedback, previousWait: (complete.output as WorkReport).wait }),
            ),
          ].join('\n\n'),
          req.outputSchema,
          true,
          2,
          false,
          (output) => stepReportErrors(output as WorkReport, step.acceptance),
          step,
        );
        if (result.status !== 'succeeded') return { ...result, usage, argv, transcriptPath };
        const report = result.output as WorkReport;
        if (
          report.status !== 'partial' ||
          report.wait ||
          report.findings.length ||
          report.open_questions.length
        )
          recovered = result;
        else
          feedback = {
            ...feedback,
            missingEvidence: report.acceptance.filter((c) => !c.met),
            recoverySummary: report.summary,
          };
      }
    }
    const failures = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      const result: RunResult =
        attempt === 0 && pendingReview
          ? { ...failure(null, pendingReview), status: 'succeeded' }
          : attempt === 0 && recovered
            ? recovered
            : await invoke(
                req.approvals && attempt === 0
                  ? ''
                  : [
                      executionBriefing(step),
                      'Mode: task TODO execution',
                      'Entry gate: a validated plan and verified earlier steps authorize only the current step within the supplied scope and permissions. Exit gate: every current criterion has concrete evidence, required Factory checks pass, and independent evidence review approves. Fix gaps in your own scope and verify them before claiming done. Report scope, permission or environment blockers honestly; do not weaken criteria or change the contract to pass.',
                      `Execute only step ${step.key}. Return the task's report schema with evidence for this step's acceptance IDs. Preserve verified work. Report partial or blocked with the concrete missing evidence when you cannot finish.`,
                      'Stop using tools and report immediately when the current step has evidence. Report status for this step alone. When its criteria are met, return done with wait null even if later TODOs remain. Use wait only for a genuine external, time-dependent prerequisite of an unmet current criterion.',
                      evidence(
                        'Execution plan and verified steps',
                        JSON.stringify({
                          current: step,
                          verified: verified
                            .filter((done) => step.depends_on.includes(done.key))
                            .map((done) => ({
                              key: done.key,
                              commit: done.commit,
                              summary: done.report.summary.slice(0, 1200),
                            })),
                        }),
                      ),
                      ...(feedback
                        ? [
                            'Correct the failed exit gate for this step. Use the recorded work and evidence. Address the concrete gaps below without repeating completed investigation or changing verified steps. Return a complete updated report.',
                            evidence('Exit-gate feedback', JSON.stringify(feedback)),
                          ]
                        : []),
                    ].join('\n\n'),
                req.outputSchema,
                false,
                step.estimate_minutes,
                !!req.approvals && attempt === 0,
                req.role.outputSchema === 'work_report'
                  ? (output) => stepReportErrors(output as WorkReport, step.acceptance)
                  : undefined,
                step,
              );
      if (result.status !== 'succeeded') {
        await log('task.todo.blocked', {
          key: step.key,
          error: result.error ?? result.status,
          errors: result.validationErrors,
        });
        return { ...result, usage, argv, transcriptPath };
      }
      const report = result.output as WorkReport | Review;
      if (!(await stillRunning())) return inactiveFailure(report);
      const claimsOk =
        'verdict' in report
          ? !!report.summary.trim()
          : report.status === 'done' && stepReportErrors(report, step.acceptance).length === 0;
      const needsAnswer =
        'status' in report && report.status === 'blocked' && report.open_questions.length > 0;
      const blockingFindings = report.findings.filter((finding) => finding.severity !== 'minor');
      if (
        result.firstOutputMissing &&
        !claimsOk &&
        !needsAnswer &&
        !result.permissionDenials?.length &&
        !blockingFindings.length &&
        !('wait' in report && report.wait)
      ) {
        await log('task.todo.blocked', { key: step.key, error: 'first_output_missing', report });
        return { ...result, usage, argv, transcriptPath };
      }
      const candidate = await ws.commitAll(req.cwd, `factory: ${task.key} TODO ${step.key}`);
      const fullTestRequired = step.acceptance.some((criterion) =>
        config.checks.test ? criterion.text.includes(`\`${config.checks.test}\``) : false,
      );
      const requiresTestEvidence =
        step.acceptance.some((criterion) => criterion.verify === 'test') ||
        fullTestRequired ||
        plan.tasks.at(-1)?.key === step.key;
      const outcomes = await runChecks({
        cwd: req.cwd,
        baseRef: base,
        config: req.checkCommands?.length ? config.checks : { custom: [] },
        allowedPaths: step.allowed_paths.length ? step.allowed_paths : ['__read_only__'],
        forbiddenPaths: config.policies.forbidden_paths,
        cache: checkCacheFor(ctx.db, project.id),
        ...(reproduces || !requiresTestEvidence ? { optional: ['test'] } : {}),
        ...(plan.tasks.at(-1)?.key !== step.key && !fullTestRequired
          ? { testScope: { required: requiresTestEvidence } }
          : {}),
        signal,
        env: checkEnv(config),
        onTestScope: async (selection) => {
          await log('task.test.scope', { key: step.key, ...selection });
        },
        timeoutMs: Math.max(1, Math.min(STEP_MS, deadline - Date.now())),
        logDir: projectPath(ctx, project, 'runs', req.runId, `todo-${plan.tasks.indexOf(step)}`),
      });
      for (const outcome of outcomes)
        if (outcome.detail?.status === 'no_tests' && requiresTestEvidence) outcome.required = true;
      const gaps = [
        ...(!claimsOk ? ['The step report does not establish every current criterion with evidence.'] : []),
        ...outcomes.filter((c) => !c.ok && c.required).map((c) => c.summary),
      ];
      // Permission, environment, scope and delegated findings require the existing routing rules.
      const externalBlock =
        needsAnswer ||
        result.permissionDenials?.length ||
        outcomes.some(
          (c) => !c.ok && c.required && (c.name === 'forbidden_paths' || c.detail?.exit_code === 127),
        ) ||
        ('wait' in report && report.wait) ||
        (blockingFindings.length &&
          (!claimsOk ||
            (gaps.length &&
              blockingFindings.some(
                (finding) => pathViolations([finding.file], task.allowedPaths, []).length > 0,
              ))));
      if (externalBlock) {
        await log('task.todo.blocked', { key: step.key, report, checks: outcomes });
        return { ...result, firstOutputMissing: false, usage, argv, transcriptPath };
      }
      if ('commands_run' in report && result.transcriptPath && result.transcriptPath !== transcriptPath) {
        const fresh = await commandEvidence(result.transcriptPath, report.commands_run, secrets);
        observations = [...fresh, ...observations].slice(0, 12);
      }
      if (!gaps.length)
        await log('task.todo.candidate', { key: step.key, commit: candidate.commit, report, observations });
      const readOnly = step.allowed_paths.length === 0 || item.kind === 'question';
      const committedPatch = await diffExcerpt(
        req.cwd,
        readOnly ? `origin/${config.project.default_branch}` : base,
      );
      const reviewResult = gaps.length
        ? null
        : await invoke(
            [
              'Mode: task TODO verification',
              'Review only the current step criteria using the Review schema. The parent criteria provide context for later steps. Approve only when the supplied change or read-only answer and observed checks establish this step. For a review deliverable, judge whether its evidence supports its verdict; a substantiated request_changes verdict is valid completed review work. A command criterion needs an actual tool result or a Factory check that supports the claimed outcome. Missing execution evidence for a criterion requiring a test is a major finding. A reproduction step may intentionally add a failing test. Give actionable findings for missing evidence. Do not perform work.',
              'The observed commands below identify the source invocation and actual tool response. Evaluate their scope, age, and output. A compound shell status applies only to the whole command. Test criteria still require Factory check evidence.',
              evidence(
                'Step and parent acceptance',
                JSON.stringify({
                  step,
                  parent: task.acceptance,
                  readOnly,
                  reproduces,
                }),
              ),
              evidence(
                'Report, checks and candidate change',
                JSON.stringify({
                  report,
                  checks: outcomes,
                  patch: committedPatch,
                  observedCommands: observations,
                }),
              ),
            ].join('\n\n'),
            getSchema('review'),
            true,
            3,
          );
      const review = reviewResult?.output as Review | null;
      if (!(await stillRunning())) return inactiveFailure(report);
      if (
        gaps.length ||
        reviewResult?.status !== 'succeeded' ||
        review?.verdict !== 'approve' ||
        !review.summary.trim() ||
        review.findings.some((finding) => finding.severity !== 'minor')
      ) {
        if (reviewResult && reviewResult.status !== 'succeeded')
          return { ...reviewResult, usage, argv, transcriptPath };
        if (!gaps.length) gaps.push(review?.summary || 'Missing evidence review');
        feedback = { step, report, checks: outcomes, review, errors: gaps, observedCommands: observations };
        const fingerprint = createHash('sha256')
          .update(
            JSON.stringify({
              tree: (await git('git', ['rev-parse', 'HEAD^{tree}'], { cwd: req.cwd })).stdout.trim(),
              claims: 'acceptance' in report ? report.acceptance : report,
              checks: outcomes.filter((c) => !c.ok && c.required).map((c) => [c.name, c.detail?.exit_code]),
              findings: review?.findings,
            }),
          )
          .digest('hex');
        const repeated = failures.has(fingerprint);
        failures.add(fingerprint);
        const correcting = !repeated && attempt < 2;
        await log('task.todo.blocked', { key: step.key, ...feedback, attempt, correcting, repeated });
        ctx.notify();
        if (correcting) continue;
        if (!allRequiredOk(outcomes) || ('status' in report && report.status !== 'done'))
          return { ...result, usage, argv, transcriptPath };
        return failure(`${TODO_BLOCKED}: ${step.key}. ${gaps.join(' ')}`, report);
      }
      const done = { key: step.key, commit: candidate.commit, report, checks: outcomes, review: review! };
      verified.push(done);
      await log('task.todo.verified', done);
      break;
    }
  }
  const reports = verified.map((step) => step.report);
  const output: WorkReport | Review =
    req.role.outputSchema === 'review'
      ? {
          verdict: reports.some(
            (report) =>
              ('verdict' in report && report.verdict === 'request_changes') ||
              report.findings.some((finding) => finding.severity !== 'minor'),
          )
            ? 'request_changes'
            : 'approve',
          summary: reports.map((r) => r.summary).join('\n\n'),
          findings: reports.flatMap((r) => r.findings),
        }
      : {
          status: 'done',
          summary: reports.map((r) => r.summary).join('\n\n'),
          files_changed: [...new Set(reports.flatMap((r) => ('files_changed' in r ? r.files_changed : [])))],
          commands_run: reports.flatMap((r) => ('commands_run' in r ? r.commands_run : [])),
          acceptance: (task.acceptance as WorkReport['acceptance']).map((criterion) => ({
            id: criterion.id,
            met: true,
            evidence: verified
              .filter((v) =>
                plan!.tasks.find((s) => s.key === v.key)?.acceptance.some((c) => c.id === criterion.id),
              )
              .map(
                (v) =>
                  `${v.key} @ ${v.commit}: ${'acceptance' in v.report ? (v.report.acceptance.find((claim) => claim.id === criterion.id)?.evidence ?? v.report.summary) : v.report.summary}`,
              )
              .join('\n'),
          })),
          open_questions: [],
          risks: reports.flatMap((r) => ('risks' in r ? r.risks : [])),
          follow_ups: reports.flatMap((r) => ('follow_ups' in r ? r.follow_ups : [])),
          findings: reports.flatMap((r) => r.findings),
          wait: null,
        };
  return { ...failure(null, output), status: 'succeeded', error: null };
}
