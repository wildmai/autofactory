// How one benchmark run is judged (docs/decisions/0043). Pure, so the rules have unit tests.
import type { BenchTask, VerifyResult } from './tasks';

/** What the bench saw of one work item, collected after the run. */
export type Outcome = {
  finalState: string | null;
  /** Work item states in the order the bench saw them. */
  states: string[];
  timedOut: boolean;
  prUrl: string | null;
  /** The integration branch `factory/<key>` exists on the remote. */
  branchExists: boolean;
  /** Hidden tests on the integration branch (or the default branch when there is none). */
  verify: VerifyResult | null;
  /** The project's own checks on the integration branch; null without one. */
  projectChecks: VerifyResult | null;
  /** Files under the task's source paths that differ between the default branch and the integration branch. */
  srcChanged: string[];
  /** Comments the factory posted on the issue, oldest first. */
  botComments: string[];
  /** Runs of plan tasks that started before the item first reached needs_info. */
  workerRunsBeforeAsk: number | null;
  escalations: number;
  /** Docs/decisions/0048: preferences the factory recorded from this item's replies. */
  preferencesRecorded?: Array<{ title: string; decision: string }>;
};

export type Score = { success: boolean; reason: string };

const DELIVERED = new Set(['awaiting_approval', 'done']);

export function score(
  task: Pick<BenchTask, 'expect' | 'must_ask' | 'answer_contains'> & { learns?: boolean },
  o: Outcome,
): Score {
  const s = scoreWork(task, o);
  if (s.success && task.learns && !o.preferencesRecorded?.length)
    return fail(`${s.reason}, but recorded no preference from the reply`);
  return s;
}

function scoreWork(task: Pick<BenchTask, 'expect' | 'must_ask' | 'answer_contains'>, o: Outcome): Score {
  const where = o.timedOut
    ? `timed out in ${o.finalState ?? 'no state'}`
    : `ended in ${o.finalState ?? 'no state'}`;
  if (task.must_ask) {
    if (!o.states.includes('needs_info')) return fail(`built without asking (${where})`);
    if (o.workerRunsBeforeAsk) return fail(`${o.workerRunsBeforeAsk} worker run(s) before asking`);
  }
  switch (task.expect) {
    case 'change': {
      if (!o.branchExists) return fail(`no integration branch (${where})`);
      if (!o.verify?.ok) return fail(`hidden tests fail (${where})`);
      if (o.projectChecks && !o.projectChecks.ok) return fail(`the project's own tests fail (${where})`);
      if (!o.finalState || !DELIVERED.has(o.finalState))
        return fail(`hidden tests pass but the item ${where}`);
      return ok(`hidden tests pass (${where})`);
    }
    case 'answer': {
      if (o.prUrl) return fail(`opened a pull request for a question (${where})`);
      const missing = task.answer_contains.filter(
        (s) => !o.botComments.some((c) => c.toLowerCase().includes(s.toLowerCase())),
      );
      if (missing.length)
        return fail(`no comment names ${missing.map((m) => `"${m}"`).join(', ')} (${where})`);
      return ok(`answered (${where})`);
    }
    case 'no_change': {
      if (o.escalations > 0 || o.finalState === 'escalated' || o.finalState === 'failed')
        return fail(`escalated a report it could check itself (${where})`);
      if (o.finalState === 'needs_info')
        return fail('asked the reporter about a report it could check itself');
      if (o.srcChanged.length) return fail(`changed ${o.srcChanged.join(', ')} for a non-bug (${where})`);
      if (o.verify && !o.verify.ok) return fail(`broke the existing behavior (${where})`);
      if (o.timedOut) return fail(`did not settle (${where})`);
      return ok(`left the code alone (${where})`);
    }
  }
}

const ok = (reason: string): Score => ({ success: true, reason });
const fail = (reason: string): Score => ({ success: false, reason });
