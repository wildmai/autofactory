// Section 6.3 (normative): Act rules, first match wins. Docs/decisions/0063: no count ends a task's loop (cycles,
// retries, reopens, a repeated failure class); the budget does (R1), and R15 stops a round that spent nothing.
import type { Decision, Review, WorkReport } from '@factory/contracts';
import type { ActAction } from './task-machine';

export const FAILURE_CLASSES = [
  'implementation_bug',
  'wrong_plan',
  'missing_info',
  'flaky_environment',
  'out_of_scope',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export type ActInput = {
  spentUsd: number;
  budgetUsd: number;
  dailyCapReached: boolean;
  run: { status: 'succeeded' | 'failed' | 'timeout' | 'invalid_output' | 'cancelled'; error: string | null };
  report: WorkReport | null;
  review: Review | null;
  /** exitCode: a command check's exit code, when it ran (ENV, docs/decisions/0066). */
  checks: Array<{ name: string; ok: boolean; required: boolean; exitCode?: number | null }>;
  /** check.acceptance answers: probability that each criterion is met, plus report_consistent. */
  acceptance: Array<{ id: string; p: number }>;
  thresholds: { auto: number; supervisor: number };
  cycle: number;
  /**
   * Docs/decisions/0064: the task's agent quota: what its role has spent on this task, against the role's
   * `budget.max_cost_usd` (null: unlimited). Used up, it ends the task's next round with R1.
   */
  quota?: { role: string; spentUsd: number; capUsd: number | null };
  /**
   * R15 (docs/decisions/0063): the previous decision on this task started another round (retry, rework, recheck,
   * replan) and nothing was spent since. Cost cannot end such a loop, so it stops here.
   */
  freeRound?: boolean;
  /** act.failure_class probabilities, once the caller has run that checkpoint. */
  failureClass?: Partial<Record<FailureClass, number>>;
  /** The supervisor's decide output, once the caller has run it (R8). */
  supervisorDecision?: Decision;
  /** F1 (docs/decisions/0028): this run's findings that code routed to another task, by owner key. */
  routedFindings?: Array<{ owner: string; file: string; title: string }>;
  /** F2 (docs/decisions/0029): the task has no allowed paths, so a rework cannot fix what it found. */
  readOnly?: boolean;
  /**
   * P1 (docs/decisions/0049): files the run changed outside the task's allowed paths, when policy allows every one of
   * them (none is in policies.forbidden_paths). Empty when any is forbidden by policy.
   */
  outsidePlan?: string[];
  /** A failed, required contract review has a specific correction or needs an upstream decision. */
  contractFailure?: { reason: string; needsDecision: boolean };
  /**
   * NP (docs/decisions/0066): the previous decision on this task started another round (rework, retry) and this round
   * ended without stronger acceptance evidence. `repeated`: the supervisor already chose a way out of the
   * standstill, and it did not move either.
   */
  noProgress?: { repeated: boolean; what: string } | null;
  /**
   * R5C (docs/decisions/0078): the checker verifies the merged work end to end after every task is accepted, so a
   * task with nothing failed and no answer below the supervisor band needs no supervisor run first.
   */
  checkerVerifies?: boolean;
};

export type ActOutcome =
  | {
      kind: 'decision';
      action: ActAction;
      ruleId: string;
      reason: string;
      decidedBy: 'rule' | 'supervisor' | 'human';
      questions?: string[];
      reworkNote?: string | null;
      /** recheck (F1): the keys of the tasks to reopen. */
      owners?: string[];
      /** P1 (docs/decisions/0049): the files the task needed outside its allowed paths. */
      paths?: string[];
    }
  | { kind: 'need'; need: 'failure_class' | 'supervisor' };

export type ActDecision = Extract<ActOutcome, { kind: 'decision' }>;

const decide = (
  action: ActAction,
  ruleId: string,
  reason: string,
  extra: Partial<ActDecision> = {},
): ActDecision => ({
  kind: 'decision',
  action,
  ruleId,
  reason,
  decidedBy: 'rule',
  ...extra,
});

export function topClass(probs: Partial<Record<FailureClass, number>>): { cls: FailureClass; p: number } {
  let best: { cls: FailureClass; p: number } = { cls: 'implementation_bug', p: 0 };
  for (const c of FAILURE_CLASSES) {
    const p = probs[c] ?? 0;
    if (p > best.p) best = { cls: c, p };
  }
  return best;
}

/** Decisions that start another round of work on a task, which R15 stops when the last one spent nothing. */
export const ROUND_ACTIONS: readonly ActAction[] = ['retry', 'rework', 'recheck', 'replan'];

/** R15 (docs/decisions/0063): a round that spent nothing goes to a person instead of round again. */
export function stopFreeRound(o: ActOutcome, freeRound: boolean | undefined): ActOutcome {
  if (!freeRound || o.kind !== 'decision' || !ROUND_ACTIONS.includes(o.action) || o.ruleId === 'R2L')
    return o;
  return decide(
    'escalate',
    'R15',
    `The last round of this task spent nothing, so the budget cannot stop it going round again (it would ${o.action}: ${o.reason}). Check that the agent CLI is signed in and that factory.yaml prices its runs (pricing.codex, pricing.jev), then \`/factory retry\`.`,
  );
}

/**
 * R1 for the agent's quota (docs/decisions/0064): the task's agent has spent its quota, so another round (or the run
 * the quota already stopped) waits for a person. Work that passes is still accepted.
 */
export function stopAtQuota(o: ActOutcome, i: Pick<ActInput, 'quota' | 'run'>): ActOutcome {
  const q = i.quota;
  if (!q || q.capUsd === null || q.spentUsd < q.capUsd || o.kind !== 'decision') return o;
  if (!ROUND_ACTIONS.includes(o.action) && i.run.error !== 'role_budget_exceeded') return o;
  return decide(
    'escalate',
    'R1',
    `Budget: the ${q.role} agent has spent $${q.spentUsd.toFixed(2)} of its $${q.capUsd.toFixed(2)} for this task. Raise the role's spend per task (or make it unlimited) in Agent roles and publish, then \`/factory retry\`.`,
  );
}

/**
 * NP and NP2 (docs/decisions/0066): the last round changed nothing, and the rules would start the same kind of round
 * again (rework, retry). Jev's or the supervisor's other answers (replan, accept, escalate) stand: only an identical
 * round is stopped. A rule's round goes to the supervisor for a different way (NP, recovered by R14); the supervisor's
 * own rework in a standstill is its way out once, and when that did not move either, a person decides (NP2).
 */
export function stopStandstill(o: ActOutcome, np: ActInput['noProgress']): ActOutcome {
  if (!np || o.kind !== 'decision' || !['rework', 'retry'].includes(o.action) || o.ruleId === 'R2L') return o;
  if (np.repeated)
    return decide(
      'escalate',
      'NP2',
      `No progress again: ${np.what}, after the supervisor's last way out. A person decides: correct the plan with \`/factory replan <note>\`, fix the settings or tools the failures point to, or \`/factory approve\` the work as it is.`,
    );
  if (o.decidedBy === 'supervisor') return o;
  return decide(
    'escalate',
    'NP',
    `No progress: ${np.what}. Another round of the same (${o.action}: ${o.reason}) would spend without moving; choose a different way (other instructions, a replan, accept, or a question for the author).`,
  );
}

export function decideAct(i: ActInput): ActOutcome {
  return stopFreeRound(stopAtQuota(stopStandstill(decideRules(i), i.noProgress), i), i.freeRound);
}

export const runBudgetExhausted = (error: string | null): boolean =>
  error === 'run_budget_exceeded' || !!error?.endsWith(': error_max_budget_usd');

export const FIRST_OUTPUT_MISSING = 'first_output_missing';

function decideRules(i: ActInput): ActOutcome {
  const { auto, supervisor } = i.thresholds;

  // R1 budget
  if (i.spentUsd >= i.budgetUsd || i.dailyCapReached) {
    const why = i.dailyCapReached
      ? 'the daily spending cap is reached; `/factory retry` after midnight or raise `budgets.daily_usd`'
      : `spent $${i.spentUsd.toFixed(2)} of the $${i.budgetUsd.toFixed(2)} budget; raise it with \`/factory budget <usd>\`, then \`/factory retry\``;
    return decide('escalate', 'R1', `Budget: ${why}.`);
  }
  // R2L usage limit (decision 0019): nothing crashed, so it does not use R2's retry. The task is ready again
  // and the scheduler starts it once the harness's limit resets.
  if (i.run.status === 'failed' && i.run.error?.startsWith('harness_api_unavailable'))
    return decide(
      'escalate',
      'ENV',
      'The model gateway or provider is unavailable. Restore its connectivity before retrying this task.',
    );
  if (i.run.status === 'failed' && i.run.error?.startsWith('usage_limit')) {
    const at = i.run.error.match(/resets at (\S+)$/)?.[1];
    return decide(
      'retry',
      'R2L',
      `The agent's usage limit is reached; the task runs again when it resets${at ? ` (${at})` : ''}.`,
    );
  }
  // 0088: preserve the work when the report or its run budget cannot be recovered in the harness.
  if (i.run.status === 'invalid_output') {
    return decide(
      'escalate',
      'R3',
      'The report is invalid after its repair. Review the saved evidence and report before retrying.',
    );
  }
  if (i.run.status === 'failed' && runBudgetExhausted(i.run.error)) {
    return decide(
      'escalate',
      'R2B',
      'The CLI stopped at its run budget. Review the saved work and available budget before retrying.',
    );
  }

  if (i.run.error === FIRST_OUTPUT_MISSING) {
    const reason =
      'The first-output checkpoint expired without a new change within the task paths. Choose the smallest verifiable change for this task before further investigation.';
    return stopStandstill(decide('rework', 'NP0', reason), i.noProgress ?? { repeated: false, what: reason });
  }
  if (i.run.error?.startsWith('task_todo_invalid') || i.run.error?.startsWith('task_todo_blocked')) {
    if (!i.supervisorDecision) return { kind: 'need', need: 'supervisor' };
    return applySupervisorDecision(i.supervisorDecision, false);
  }

  if (i.freeRound && ['orchestrator_restart', 'run_lost', 'cancelled'].includes(i.run.error ?? '')) {
    return decide(
      'escalate',
      'R2I',
      'The last attempt was interrupted and its usage was not recorded. Review the saved work and usage before retrying.',
    );
  }

  // R2 timeout or crash
  if (i.run.status === 'timeout' || i.run.status === 'failed' || i.run.status === 'cancelled') {
    const what = i.run.status === 'timeout' ? 'timed out' : `crashed (${i.run.error ?? 'no error text'})`;
    return decide(
      'retry',
      'R2',
      `The run ${what}; retrying from the preserved execution context and evidence.`,
    );
  }
  // ENV (docs/decisions/0066): a required check could not run at all on this host (the shell could not find or run
  // its command). That is the host's or the settings' problem, not the work's: another round cannot fix it.
  const unrunnable = i.checks.filter(
    (c) => !c.ok && c.required && (c.exitCode === 127 || c.exitCode === 126),
  );
  if (unrunnable.length) {
    const names = unrunnable.map((c) => `${c.name} (exit ${c.exitCode})`).join(', ');
    return decide(
      'escalate',
      'ENV',
      `The check ${names} could not run on this host: its command was not found or not executable. That is a problem with the host or the project's check commands, not with the work. Fix the command in Settings → Checks or install what it needs on the host, then \`/factory retry\`.`,
    );
  }
  // F1 (docs/decisions/0028): the problem is in another task's work. Reopen it and check again afterwards, instead of
  // reworking this task, which may not change those files.
  const routed = i.routedFindings ?? [];
  if (routed.length) {
    const owners = [...new Set(routed.map((f) => f.owner))];
    const problems = routed.map((f) => `${f.title} (${f.owner}: ${f.file})`).join('; ');
    return decide(
      'recheck',
      'F1',
      `Found ${routed.length} problem(s) in the work of ${owners.join(', ')}: ${problems}. Reopening ${owners.join(', ')}, then checking again.`,
      { owners },
    );
  }
  // F2 (docs/decisions/0029): a task that may not change files found problems nothing could place. Reworking it
  // cannot help, so the supervisor replans with what it found. Low acceptance answers are not something it found:
  // they fall through to the supervisor like any task's (docs/decisions/0039).
  if (i.readOnly) {
    const severe = [...(i.review?.findings ?? []), ...(i.review ? [] : (i.report?.findings ?? []))].filter(
      (f) => f.severity === 'blocker' || f.severity === 'major',
    );
    const problems = [
      ...severe.map((f) => `${f.severity}: ${f.title} (${f.file})`),
      ...(i.review?.verdict === 'request_changes' && severe.length === 0
        ? [`the review asks for changes: ${i.review.summary}`]
        : []),
      ...i.checks.filter((c) => !c.ok && c.required).map((c) => `check ${c.name} failed`),
      ...(i.report && i.report.status !== 'done' ? [`the report says ${i.report.status}`] : []),
    ];
    if (problems.length)
      return decide(
        'replan',
        'F2',
        `This task may not change files, and found problems no task owns: ${problems.join('; ')}. Replan to fix them.`,
      );
  }
  // R4 blocked with questions
  if (i.report?.status === 'blocked' && i.report.open_questions.length > 0) {
    return decide('escalate', 'R4', 'The agent is blocked and needs answers.', {
      questions: i.report.open_questions,
    });
  }
  if (i.contractFailure) {
    const { needsDecision, reason } = i.contractFailure;
    return decide(needsDecision ? 'escalate' : 'rework', 'CONTRACT', `Contract alignment: ${reason}`);
  }
  // P1 (docs/decisions/0049): the work is done and only went outside the plan's paths, to files policy allows. The
  // project needed those files changed (its own tests, a config next to the code), so the plan scoped the task too
  // narrowly. A rework could only undo a change the project needs; a replan gives those paths to a task.
  const failedRequired = i.checks.filter((c) => !c.ok && c.required).map((c) => c.name);
  if (
    i.outsidePlan?.length &&
    failedRequired.length === 1 &&
    failedRequired[0] === 'forbidden_paths' &&
    i.report?.status === 'done'
  ) {
    const files = i.outsidePlan.slice(0, 10).join(', ');
    return decide(
      'replan',
      'P1',
      `The work needed ${files} outside the task's allowed paths, and every other required check passed: the plan's paths are too narrow. The task's own required checks need these files changed together with its work, so they belong in the same task, not a later one; a task kept under the same key gets them added to its allowed paths.`,
      { paths: i.outsidePlan },
    );
  }
  // R5 accept
  const checksOk = i.checks.every((c) => c.ok || !c.required);
  const acceptanceOk = i.acceptance.length > 0 && i.acceptance.every((a) => a.p >= auto);
  const severeFinding = (i.review?.findings ?? []).some(
    (f) => f.severity === 'blocker' || f.severity === 'major',
  );
  const reviewOk = !severeFinding && i.review?.verdict !== 'request_changes';
  if (checksOk && acceptanceOk && i.report?.status === 'done' && reviewOk) {
    return decide(
      'accept',
      'R5',
      `All checks passed and all ${i.acceptance.length} acceptance answers are at or above ${auto}.`,
    );
  }
  // R5C (docs/decisions/0078): everything passed and the agent claims every criterion with evidence; Jev's answers
  // are short of `auto` but none is below the supervisor band, and the checker verifies the merged work afterwards.
  // A supervisor run here only re-read the files Jev had judged (every R8 accept in the ledger said so).
  if (
    i.checkerVerifies &&
    checksOk &&
    i.report?.status === 'done' &&
    reviewOk &&
    i.acceptance.length > 0 &&
    i.acceptance.every((a) => a.p >= supervisor) &&
    claimsEveryCriterion(i)
  ) {
    return decide(
      'accept',
      'R5C',
      `All checks passed, the agent gives evidence for every criterion and Jev's answers are all at or above ${supervisor}; the checker verifies the merged work.`,
    );
  }
  // R6 (a repeated failure class) is gone (docs/decisions/0063): the budget ends a loop, not a count.
  // Nothing failed (checks, report and review are fine), only acceptance answers fall short: there is no failure to
  // classify, so the supervisor decides as in R8 instead of R7 escalating an unclear class (docs/decisions/0013).
  if (checksOk && i.report?.status === 'done' && reviewOk) {
    if (!i.supervisorDecision) return { kind: 'need', need: 'supervisor' };
    return applySupervisorDecision(i.supervisorDecision, checksOk);
  }
  // R7 needs act.failure_class
  if (!i.failureClass) return { kind: 'need', need: 'failure_class' };
  const top = topClass(i.failureClass);
  if (top.p < supervisor) {
    return decide('escalate', 'R7', `Failure class is unclear (top ${top.cls} at ${top.p.toFixed(2)}).`);
  }
  // R8 supervisor band
  const inBand = (p: number) => p >= supervisor && p < auto;
  if (inBand(top.p) || i.acceptance.some((a) => inBand(a.p))) {
    if (!i.supervisorDecision) return { kind: 'need', need: 'supervisor' };
    return applySupervisorDecision(i.supervisorDecision, checksOk);
  }
  // R9–R12 confident failure classes
  if (top.cls === 'implementation_bug') {
    return decide(
      'rework',
      'R9',
      `Implementation bug (p=${top.p.toFixed(2)}); reworking in cycle ${i.cycle + 1}.`,
    );
  }
  if (top.cls === 'wrong_plan') return decide('replan', 'R10', `The plan is wrong (p=${top.p.toFixed(2)}).`);
  if (top.cls === 'missing_info') {
    return decide('escalate', 'R11', `Information is missing (p=${top.p.toFixed(2)}).`, {
      questions: i.report?.open_questions ?? [],
    });
  }
  if (top.cls === 'flaky_environment') {
    return decide('retry', 'R12', `Flaky environment (p=${top.p.toFixed(2)}); retrying.`);
  }
  // R13
  return decide('escalate', 'R13', `Nothing else applies: ${top.cls} at ${top.p.toFixed(2)}.`);
}

/** R5C: a review approves; a work report claims each judged criterion met, with evidence. */
function claimsEveryCriterion(i: ActInput): boolean {
  if (i.review) return i.review.verdict === 'approve';
  const claims = new Map((i.report?.acceptance ?? []).map((c) => [c.id, c]));
  return i.acceptance
    .filter((a) => a.id !== 'report_consistent')
    .every((a) => {
      const c = claims.get(a.id);
      return !!c?.met && String(c.evidence ?? '').trim().length > 0;
    });
}

/** R8: apply the supervisor's action, but never accept with a failed check. */
export function applySupervisorDecision(decision: Decision, checksOk: boolean): ActOutcome {
  // The agent reads the decision's reason as the supervisor's note, so rework instructions travel in it.
  let d = decision;
  const base = { decidedBy: 'supervisor' as const, reworkNote: d.rework_instructions };
  if (d.action === 'rework' && d.rework_instructions) d = { ...d, reason: withInstructions(d) };
  if (d.action === 'accept' && !checksOk) {
    return decide('rework', 'R8', `Supervisor accepted, but a required check failed: ${d.reason}`, base);
  }
  return decide(d.action, 'R8', d.reason, {
    ...base,
    questions: d.question_for_human ? [d.question_for_human] : [],
  });
}

/**
 * Docs/decisions/0021: a person accepted an escalated task with `/factory approve`. The engine only allows that for
 * a succeeded run with every required check ok; this re-checks it, since the Act job reads the ledger later.
 */
export function decideHumanApproval(i: ActInput): ActOutcome {
  if (i.run.status !== 'succeeded')
    return decide(
      'escalate',
      'human_approve',
      `Cannot accept on approval: the last run did not succeed (${i.run.error ?? i.run.status}).`,
    );
  const failed = i.checks.filter((c) => !c.ok && c.required).map((c) => c.name);
  if (failed.length)
    return decide(
      'escalate',
      'human_approve',
      `Cannot accept on approval: required check ${failed.join(', ')} failed.`,
    );
  return decide('accept', 'human_approve', 'Accepted by a person with `/factory approve`.', {
    decidedBy: 'human',
  });
}

const withInstructions = (d: Decision): string =>
  d.rework_instructions ? `${d.reason} Instructions: ${d.rework_instructions}` : d.reason;

/**
 * Docs/decisions/0022: escalations that wait for a person. The budget (R1) is a limit a person sets, and a round that
 * spent nothing (R15, docs/decisions/0063) would round again for free; a supervisor
 * question for the issue's author (R8) is the one thing the factory cannot answer itself. An agent's own questions
 * (R4, R11) and every failure go to the supervisor to recover first.
 */
export function waitsForPerson(o: ActDecision): boolean {
  return (
    o.ruleId === 'R1' ||
    o.ruleId === 'R2B' ||
    o.ruleId === 'R2I' ||
    o.ruleId === 'R3' ||
    o.ruleId === 'R15' ||
    // Docs/decisions/0066: the host or settings (ENV), and a standstill the supervisor could not end (NP2).
    o.ruleId === 'ENV' ||
    o.ruleId === 'CONTRACT' ||
    o.ruleId === 'NP2' ||
    (o.ruleId === 'R8' && (o.questions?.length ?? 0) > 0)
  );
}

/**
 * R14 (docs/decisions/0022): the supervisor's recovery from an escalation. Accept only work whose run succeeded with
 * every required check ok; escalate only with a question for the issue's author.
 */
export function applyRecovery(d: Decision, i: ActInput, escalation: ActDecision): ActDecision {
  const base = { decidedBy: 'supervisor' as const, reworkNote: d.rework_instructions };
  // The escalation's rule id is on its own decision row; agents read this reason and must not see rule ids.
  const from = `Recovered from an escalation (${escalation.reason})`;
  const checksOk = i.checks.every((c) => c.ok || !c.required);
  switch (d.action) {
    case 'accept':
      if (i.run.status === 'succeeded' && checksOk)
        return decide('accept', 'R14', `${from}: ${d.reason}`, base);
      return decide(
        'rework',
        'R14',
        `${from}: the supervisor would accept, but the run or a required check failed. ${withInstructions(d)}`,
        base,
      );
    case 'rework':
      return decide('rework', 'R14', `${from}: ${withInstructions(d)}`, base);
    case 'retry':
      return decide('retry', 'R14', `${from}: ${d.reason}`, base);
    case 'replan':
      return decide('replan', 'R14', `${from}: ${withInstructions(d)}`, base);
    case 'escalate':
      return decide(
        'escalate',
        'R14',
        d.question_for_human ? d.reason : `${from}; the supervisor gave up: ${d.reason}`,
        {
          ...base,
          questions: d.question_for_human ? [d.question_for_human] : [],
        },
      );
  }
}
