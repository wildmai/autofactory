// no count ends it (a retried checker, reopens); the budget does, and a round that spent nothing stops (C4).
import type { WorkReport } from '@factory/contracts';
import { runBudgetExhausted } from './act';
import { isRetiredCriterion } from './retired';
// Docs/decisions/0029: the work item's Act after its Check phase (rules C1–C4, first match wins). Docs/decisions/0063:

export type ItemCheckInput = {
  /** The full command checks on the integration branch passed. */
  checksOk: boolean;
  /** Failed checks that fail at the integration branch's base too: the default branch was already broken. */
  brokenBase: string[];
  /** Failed checks bisect could not place on one task's merge. */
  unplacedChecks: string[];
  /** The checker's run, when the full checks passed and it ran. */
  checker: {
    status: 'succeeded' | 'failed' | 'timeout' | 'invalid_output' | 'cancelled';
    error: string | null;
  } | null;
  report: WorkReport | null;
  /** check.acceptance on the checker's report, one answer per item-level criterion. */
  acceptance: Array<{ id: string; p: number }>;
  thresholds: { auto: number; supervisor: number };
  /** Blocker or major findings (or failed checks) routed to an owner task. */
  routed: Array<{ owner: string; file: string; title: string }>;
  /** Blocker or major findings no task owns. */
  unrouted: Array<{ file: string; title: string }>;
  /**
   * Docs/decisions/0063: the previous Check-phase decision started another round (a checker retry, a reopen, a
   * replan) and the work item spent nothing since, so cost cannot end the loop.
   */
  freeRound?: boolean;
};

export type ItemCheckOutcome = {
  rule: 'C0' | 'C0L' | 'C1' | 'C2' | 'C3' | 'C4';
  action: 'retry' | 'pass' | 'reopen' | 'replan' | 'escalate';
  reason: string;
  /** reopen: the keys of the tasks to reopen. */
  owners?: string[];
  /** pass: criteria the checker proved that Jev judged below auto, and a doubted report (listed in the PR; no auto-merge). */
  uncertain?: string[];
};

const list = (xs: string[]) => xs.join('; ');

/** check.acceptance's question whether the checker's report agrees with the change (section 10.3). */
export const REPORT_CONSISTENT = 'report_consistent';
/** How an uncertain report_consistent reads in the PR (docs/decisions/0046). */
export const REPORT_CONSISTENT_TEXT = "The checker's report matches the merged change";

/** The whole-issue criterion every work item's Check phase is judged on. */
export const ISSUE_CRITERION = {
  id: 'ISSUE',
  text: 'The merged change does what the issue asks, end to end',
} as const;

/** The work item's criteria: each task's, as `<task key>/<id>`, then ISSUE. */
export function itemCriteria(
  planTasks: Array<{ key: string; acceptance: unknown }>,
): Array<{ id: string; text: string }> {
  return [
    ...planTasks.flatMap((t) =>
      (t.acceptance as Array<{ id: string; text: string }>)
        // Docs/decisions/0068: a criterion about the retired change-size limit is not checked.
        .filter((c) => !isRetiredCriterion(c))
        .map((c) => ({
          id: `${t.key}/${c.id}`,
          text: c.text,
        })),
    ),
    { ...ISSUE_CRITERION },
  ];
}

export function decideItemCheck(i: ItemCheckInput): ItemCheckOutcome {
  const o = decideItemRules(i);
  if (!i.freeRound || o.rule === 'C0L' || !['retry', 'reopen', 'replan'].includes(o.action)) return o;
  return {
    rule: 'C4',
    action: 'escalate',
    reason: `The last round of checks spent nothing, so the budget cannot stop another (${o.reason}). Check that the agent CLI is signed in and that factory.yaml prices its runs (pricing.codex, pricing.jev).`,
  };
}

function decideItemRules(i: ItemCheckInput): ItemCheckOutcome {
  const { auto, supervisor } = i.thresholds;
  const run = i.checker;
  // C0: recover a crash, but keep the evidence from an exhausted report repair or run budget (0088).
  // C0L (docs/decisions/0055, like R2L): the account's usage limit is not a crash, so it does not spend C0's retry;
  // the checker runs again once the limit resets.
  if (run?.status === 'failed' && run.error?.startsWith('usage_limit')) {
    const at = run.error.match(/resets at (\S+)$/)?.[1];
    return {
      rule: 'C0L',
      action: 'retry',
      reason: `The agent's usage limit is reached; the checker runs again when it resets${at ? ` (${at})` : ''}.`,
    };
  }
  if (run && (run.status === 'invalid_output' || runBudgetExhausted(run.error))) {
    return {
      rule: 'C0',
      action: 'escalate',
      reason: `The checker could not finish its report (${run.error ?? run.status}). Review the saved evidence before retrying.`,
    };
  }
  if (run && run.status !== 'succeeded') {
    const what = `${run.status}${run.error ? ` (${run.error})` : ''}`;
    return { rule: 'C0', action: 'retry', reason: `The checker run failed: ${what}; running it again.` };
  }
  if (i.brokenBase.length)
    return {
      rule: 'C4',
      action: 'escalate',
      reason: `Check ${i.brokenBase.join(', ')} already fails on the default branch, before any of this work: a person has to fix the branch first.`,
    };
  // C2: problems placed on a task's work go back to that task.
  if (i.routed.length) {
    const owners = [...new Set(i.routed.map((f) => f.owner))];
    return {
      rule: 'C2',
      action: 'reopen',
      owners,
      reason: `Found ${i.routed.length} problem(s) in the work of ${owners.join(', ')}: ${list(i.routed.map((f) => `${f.title} (${f.owner}: ${f.file})`))}. Reopening ${owners.join(', ')}.`,
    };
  }
  // Docs/decisions/0046: a low answer alone is doubt, not a problem. A criterion fails when the checker says it is
  // not met, or does not claim it and Jev does not find it met; one the checker proved stays uncertain, as does a
  // report Jev finds inconsistent. Replanning on doubt alone repeats the same work until the reopens run out.
  const claim = (id: string) => i.report?.acceptance.find((a) => a.id === id)?.met;
  const unmet = i.acceptance.filter(
    (a) => a.id !== REPORT_CONSISTENT && (claim(a.id) === false || (claim(a.id) !== true && a.p < auto)),
  );
  const uncertain = i.acceptance
    .filter((a) => !unmet.includes(a))
    .filter((a) => (a.id === REPORT_CONSISTENT ? a.p < supervisor : a.p < auto))
    .map((a) => a.id);
  const problems = [
    ...(i.checksOk ? [] : i.unplacedChecks.length ? [`failed checks: ${i.unplacedChecks.join(', ')}`] : []),
    ...(run && i.report?.status !== 'done'
      ? [`the checker reported ${i.report?.status ?? 'no report'}`]
      : []),
    ...i.unrouted.map((f) => `${f.title} (${f.file})`),
    ...i.routed.map((f) => `${f.title} (${f.owner}: ${f.file})`),
    ...(unmet.length
      ? [`criteria not met: ${unmet.map((a) => `${a.id} (${a.p.toFixed(2)})`).join(', ')}`]
      : []),
  ];
  // C1: everything passed; low answers on what the checker proved are listed in the PR, not blocking (0046).
  if (problems.length === 0 && i.checksOk && run)
    return {
      rule: 'C1',
      action: 'pass',
      uncertain,
      reason: `The merged work passed the full checks and the checker found every criterion met.${uncertain.length ? ` Judged uncertain, for the reviewer: ${uncertain.join(', ')}.` : ''}`,
    };
  return {
    rule: 'C3',
    action: 'replan',
    reason: `The checker found problems no single task owns: ${list(problems)}. Replan to fix them.`,
  };
}
