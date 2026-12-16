// Section 6.1 (normative): work item transitions.

export type WorkState =
  | 'received'
  | 'triaging'
  | 'needs_info'
  | 'awaiting_human'
  | 'planning'
  | 'in_progress'
  | 'replanning'
  | 'accepting'
  | 'awaiting_approval'
  | 'done'
  | 'rejected'
  | 'escalated'
  | 'paused'
  | 'cancelled'
  | 'failed';

export type WorkKind =
  | 'idea'
  | 'feature'
  | 'bug'
  | 'refactor'
  | 'docs'
  | 'ops'
  | 'question'
  | 'out_of_scope'
  | 'scheduled'
  | 'internal';

export const TERMINAL_WORK_STATES: ReadonlySet<WorkState> = new Set([
  'done',
  'rejected',
  'cancelled',
  'failed',
]);
export const isOpenWorkState = (s: WorkState): boolean => !TERMINAL_WORK_STATES.has(s);
/** States in which the factory waits on a person (the "4 wait on a person" in the 6.1 picture). */
export const WAITING_ON_PERSON: ReadonlySet<WorkState> = new Set([
  'needs_info',
  'awaiting_human',
  'awaiting_approval',
  'escalated',
]);

const BUILDABLE_KINDS: ReadonlySet<WorkKind> = new Set([
  'feature',
  'bug',
  'refactor',
  'docs',
  'ops',
  'idea',
  'question',
  'scheduled',
  'internal',
]);

export type Route = 'auto' | 'supervisor' | 'human';

export type WorkItemEvent =
  | { type: 'intake.accepted' }
  | {
      type: 'triage.routed';
      route: Route;
      kind: WorkKind;
      readiness: number;
      duplicateOf: string | null;
      reason: string;
    }
  | { type: 'comment.added'; authorIsBot: boolean }
  /** Docs/decisions/0060: nobody answered the questions after every reminder; triage goes ahead with assumptions. */
  | { type: 'wait.expired' }
  | { type: 'command.type'; kind: WorkKind; hasWriteAccess: boolean }
  | { type: 'command.approve'; hasWriteAccess: boolean }
  | { type: 'command.replan'; hasWriteAccess: boolean; note: string }
  | { type: 'command.retry'; hasWriteAccess: boolean }
  | { type: 'command.pause' }
  | { type: 'command.resume' }
  | { type: 'command.stop' }
  | { type: 'issue.closed' }
  /** Docs/decisions/0033: another factory holds the earliest claim on the issue; this one stands down quietly. */
  | { type: 'claim.lost'; reason: string }
  | { type: 'plan.valid' }
  | { type: 'plan.invalid'; attempt: number; errors: string[] }
  /** Docs/decisions/0045: the supervisor found that the code already does what the issue asks. */
  | { type: 'plan.no_change'; reason: string }
  | { type: 'task.settled'; allAccepted: boolean }
  | { type: 'task.replan_requested'; reason: string }
  | { type: 'task.escalated'; reason: string }
  | { type: 'pr.ready' }
  | { type: 'answer.posted' }
  | { type: 'integration.failed'; reason: string }
  /** Docs/decisions/0029: the work item's Check phase (the checker) and its Act (rules C1–C4). */
  | { type: 'integration.passed' }
  | { type: 'check.retry' }
  /** Docs/decisions/0131: an agent prepares the integration checkout, then the full checks run again. */
  | { type: 'check.prepare' }
  | { type: 'check.reopen'; reason: string }
  | { type: 'check.replan'; note: string }
  | { type: 'pr.merged'; hasWriteAccess: boolean }
  /** Docs/decisions/0050: a person closed the factory's pull request without merging it. */
  | { type: 'pr.closed' }
  | { type: 'budget.exceeded'; reason: string }
  /** ADR 0108: verified legacy cost blocker, restored to its recorded phase. */
  | {
      type: 'budget.obsolete';
      phase: 'planning' | 'replanning' | 'in_progress' | 'accepting';
      reason: string;
    }
  /** Docs/decisions/0033: resumed again and again without progress; a person looks before more is spent. */
  | { type: 'stalled'; reason: string }
  /**
   * Docs/decisions/0066: every escalated task was escalated by something that no longer applies (a retired check).
   * The item goes back to work and those tasks are decided again on their runs.
   */
  | { type: 'escalation.obsolete'; reason: string };

export type WorkItemEffect =
  | { type: 'judge'; checkpoint: 'intake.triage' }
  | { type: 'supervisor'; mode: 'plan' | 'replan' | 'triage'; note?: string }
  | { type: 'analyst.clarify' }
  | {
      type: 'comment';
      template:
        | 'picked_up'
        | 'triaged'
        | 'rejected'
        | 'no_change'
        | 'pr_closed'
        | 'ask_type'
        | 'approval'
        | 'done'
        | 'escalation'
        | 'paused'
        | 'resumed'
        | 'cancelled'
        | 'check';
      reason?: string;
    }
  | { type: 'attention'; reason: string }
  | { type: 'attention.clear' }
  | { type: 'plan.apply' }
  | { type: 'integrate' }
  | { type: 'checker.run' }
  | { type: 'subissues.close' }
  | { type: 'runs.pause' }
  | { type: 'runs.kill' }
  | { type: 'tasks.retry_escalated' }
  | { type: 'tasks.approve_escalated' }
  | { type: 'tasks.redecide_escalated'; reason: string }
  | { type: 'tasks.recover_cost'; reason: string }
  | { type: 'schedule' }
  | { type: 'status.sync' };

export type WorkItemContext = {
  state: WorkState;
  /** work_items.kind; a rejected item a person reopens keeps it when it can be built (docs/decisions/0036). */
  kind?: WorkKind | null;
  pausedFrom: WorkState | null;
  /** p >= auto threshold for the duplicate question (intake.triage). */
  duplicateAboveAuto?: boolean;
  /** A person already replied to the clarifying questions once (decision 0018: one round, then plan). */
  questionsAnswered?: boolean;
  /** The current plan's tasks, for `escalated + command.approve` (docs/decisions/0021). */
  approval?: ApprovalState;
};

/**
 * Task keys of the current plan: escalated tasks a person may accept (latest run succeeded, required checks ok),
 * escalated tasks they may not, and tasks that are neither accepted nor escalated.
 */
export type ApprovalState = { approvable: string[]; blocked: string[]; unfinished: string[] };

export type WorkItemTransition = {
  next: WorkState;
  effects: WorkItemEffect[];
  /** Value for work_items.paused_from after the transition (undefined = unchanged). */
  pausedFrom?: WorkState | null;
  /** Value for work_items.kind after the transition (undefined = unchanged). */
  kind?: WorkKind;
};

const comment = (
  template: Extract<WorkItemEffect, { type: 'comment' }>['template'],
  reason?: string,
): WorkItemEffect =>
  reason === undefined ? { type: 'comment', template } : { type: 'comment', template, reason };

/**
 * Pure transition function. Returns null when the event does not apply in the current state
 * (the engine logs and ignores it). Guards are evaluated in table order; "any open state" rows come last
 * except where noted.
 */
export function transitionWorkItem(ctx: WorkItemContext, event: WorkItemEvent): WorkItemTransition | null {
  const s = ctx.state;
  const open = isOpenWorkState(s);

  // Rows that apply in any open state.
  if (open && (event.type === 'command.stop' || event.type === 'issue.closed')) {
    return {
      next: 'cancelled',
      effects: [
        { type: 'runs.kill' },
        comment('cancelled'),
        { type: 'attention.clear' },
        { type: 'status.sync' },
      ],
    };
  }
  // Docs/decisions/0033: the issue is another factory's; stop here without writing to its issue.
  if (open && event.type === 'claim.lost') {
    return { next: 'cancelled', effects: [{ type: 'runs.kill' }, { type: 'attention.clear' }] };
  }
  if (open && event.type === 'stalled' && s !== 'escalated' && s !== 'paused') {
    return {
      next: 'escalated',
      pausedFrom: s,
      effects: [
        { type: 'runs.pause' },
        { type: 'attention', reason: event.reason },
        comment('escalation', event.reason),
        { type: 'status.sync' },
      ],
    };
  }
  if (open && event.type === 'command.pause' && s !== 'paused') {
    return {
      next: 'paused',
      pausedFrom: s,
      effects: [{ type: 'runs.pause' }, comment('paused'), { type: 'status.sync' }],
    };
  }

  switch (s) {
    case 'received':
      if (event.type === 'intake.accepted') {
        return {
          next: 'triaging',
          effects: [
            { type: 'judge', checkpoint: 'intake.triage' },
            comment('picked_up'),
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    case 'triaging':
      if (event.type !== 'triage.routed') return null;
      if (event.route === 'supervisor')
        return { next: 'triaging', effects: [{ type: 'supervisor', mode: 'triage' }] };
      if (event.route === 'human') {
        return {
          next: 'awaiting_human',
          effects: [
            { type: 'attention', reason: `Triage is unsure: ${event.reason}` },
            comment('triaged'),
            comment('ask_type', event.reason),
            { type: 'status.sync' },
          ],
        };
      }
      // route auto
      if (event.kind === 'out_of_scope' || (event.duplicateOf !== null && ctx.duplicateAboveAuto)) {
        const reason = event.kind === 'out_of_scope' ? event.reason : `Duplicate of ${event.duplicateOf}`;
        return {
          next: 'rejected',
          kind: event.kind,
          effects: [comment('rejected', reason), { type: 'status.sync' }],
        };
      }
      if (event.readiness <= 2 && !ctx.questionsAnswered) {
        return {
          next: 'needs_info',
          kind: event.kind,
          effects: [{ type: 'analyst.clarify' }, comment('triaged'), { type: 'status.sync' }],
        };
      }
      // After one answered round the planner decides what is still open with best practice (0018).
      if (BUILDABLE_KINDS.has(event.kind) && (event.readiness >= 3 || ctx.questionsAnswered)) {
        return {
          next: 'planning',
          kind: event.kind,
          effects: [{ type: 'supervisor', mode: 'plan' }, comment('triaged'), { type: 'status.sync' }],
        };
      }
      return null;

    case 'needs_info':
      if ((event.type === 'comment.added' && !event.authorIsBot) || event.type === 'wait.expired') {
        return {
          next: 'triaging',
          effects: [{ type: 'judge', checkpoint: 'intake.triage' }, { type: 'status.sync' }],
        };
      }
      return null;

    case 'awaiting_human':
      if ((event.type === 'command.type' || event.type === 'command.approve') && event.hasWriteAccess) {
        return {
          next: 'planning',
          ...(event.type === 'command.type' ? { kind: event.kind } : {}),
          effects: [
            { type: 'attention.clear' },
            { type: 'supervisor', mode: 'plan' },
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    case 'planning':
      if (event.type === 'plan.valid')
        return {
          next: 'in_progress',
          effects: [{ type: 'plan.apply' }, { type: 'schedule' }, { type: 'status.sync' }],
        };
      // Docs/decisions/0045: nothing to change. Rejected, so `/factory replan <note>` overrules it (0036).
      if (event.type === 'plan.no_change')
        return { next: 'rejected', effects: [comment('no_change', event.reason), { type: 'status.sync' }] };
      // ADR 0108: repair rejected plans with feedback; repeated identical rejection or a terminal failure stops planning.
      if (event.type === 'plan.invalid') {
        const reason = `The plan was rejected after ${event.attempt} attempt(s): ${event.errors.slice(0, 3).join('; ')}`;
        return {
          next: 'escalated',
          pausedFrom: 'planning',
          effects: [{ type: 'attention', reason }, comment('escalation', reason), { type: 'status.sync' }],
        };
      }
      return null;

    case 'in_progress':
      if (event.type === 'task.settled' && event.allAccepted)
        return { next: 'accepting', effects: [{ type: 'integrate' }, { type: 'status.sync' }] };
      if (event.type === 'task.replan_requested')
        return {
          next: 'replanning',
          effects: [{ type: 'supervisor', mode: 'replan', note: event.reason }, { type: 'status.sync' }],
        };
      // Section 7.5: `/factory replan <note>` sends the work item to replanning.
      if (event.type === 'command.replan' && event.hasWriteAccess) {
        return {
          next: 'replanning',
          effects: [
            { type: 'runs.kill' },
            { type: 'supervisor', mode: 'replan', note: event.note },
            { type: 'status.sync' },
          ],
        };
      }
      if (event.type === 'task.escalated') {
        return {
          next: 'escalated',
          pausedFrom: 'in_progress',
          effects: [{ type: 'attention', reason: event.reason }, { type: 'status.sync' }],
        };
      }
      return null;

    case 'replanning':
      if (event.type === 'plan.valid')
        return {
          next: 'in_progress',
          effects: [{ type: 'plan.apply' }, { type: 'schedule' }, { type: 'status.sync' }],
        };
      // Docs/decisions/0045: what the tasks found shows nothing needs to change (a bug that does not reproduce).
      if (event.type === 'plan.no_change')
        return {
          next: 'rejected',
          effects: [
            { type: 'attention.clear' },
            { type: 'subissues.close' },
            comment('no_change', event.reason),
            { type: 'status.sync' },
          ],
        };
      // ADR 0108: repair rejected plans with feedback; repeated identical rejection or a terminal failure stops planning.
      if (event.type === 'plan.invalid') {
        const reason = `The new plan was rejected after ${event.attempt} attempt(s): ${event.errors.slice(0, 3).join('; ')}`;
        return {
          next: 'escalated',
          pausedFrom: 'replanning',
          effects: [{ type: 'attention', reason }, comment('escalation', reason), { type: 'status.sync' }],
        };
      }
      return null;

    case 'accepting':
      // Not in the 6.1 table: full checks on the integration branch can fail (docs/decisions/0004).
      if (event.type === 'integration.failed') {
        return {
          next: 'escalated',
          pausedFrom: 'in_progress',
          effects: [
            { type: 'attention', reason: event.reason },
            comment('escalation', event.reason),
            { type: 'status.sync' },
          ],
        };
      }
      // Docs/decisions/0029: the full checks passed; the checker checks the merged work against the issue.
      if (event.type === 'integration.passed' || event.type === 'check.retry')
        return { next: 'accepting', effects: [{ type: 'checker.run' }] };
      // Docs/decisions/0131: the integrate job carries out the supervisor's prepare decision before it checks again.
      if (event.type === 'check.prepare') return { next: 'accepting', effects: [{ type: 'integrate' }] };
      // C2: the owners of the findings were reopened; the item works again and comes back to its Check phase.
      if (event.type === 'check.reopen')
        return { next: 'in_progress', effects: [comment('check', event.reason), { type: 'status.sync' }] };
      // C3: nothing could be placed; the supervisor replans with the checker's findings.
      if (event.type === 'check.replan')
        return {
          next: 'replanning',
          effects: [
            comment('check', event.note),
            { type: 'supervisor', mode: 'replan', note: event.note },
            { type: 'status.sync' },
          ],
        };
      // Question playbook (section 9.3, docs/decisions/0005): the analyst's answer is the deliverable, no PR.
      if (event.type === 'answer.posted') {
        return {
          next: 'done',
          effects: [{ type: 'attention.clear' }, { type: 'subissues.close' }, { type: 'status.sync' }],
        };
      }
      if (event.type === 'pr.ready') {
        return {
          next: 'awaiting_approval',
          effects: [
            comment('approval'),
            { type: 'attention', reason: 'Pull request ready for approval' },
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    case 'awaiting_approval':
      if ((event.type === 'command.approve' || event.type === 'pr.merged') && event.hasWriteAccess) {
        return {
          next: 'done',
          effects: [
            { type: 'attention.clear' },
            { type: 'subissues.close' },
            comment('done'),
            { type: 'status.sync' },
          ],
        };
      }
      if (event.type === 'command.replan' && event.hasWriteAccess) {
        return {
          next: 'replanning',
          effects: [
            { type: 'attention.clear' },
            { type: 'supervisor', mode: 'replan', note: event.note },
            { type: 'status.sync' },
          ],
        };
      }
      // Docs/decisions/0050: closing the pull request unmerged says no to this change; `/factory replan` plans again.
      if (event.type === 'pr.closed') {
        return {
          next: 'rejected',
          effects: [
            { type: 'attention.clear' },
            { type: 'subissues.close' },
            comment('pr_closed'),
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    case 'paused':
      if (event.type === 'command.resume') {
        const next = ctx.pausedFrom ?? 'in_progress';
        return {
          next,
          pausedFrom: null,
          effects: [
            comment('resumed'),
            next === 'planning' ? { type: 'supervisor', mode: 'plan' } : { type: 'schedule' },
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    // Docs/decisions/0036: a person overrules a rejection (a duplicate or out-of-scope call) and the item is planned.
    case 'rejected':
      if ((event.type === 'command.replan' || event.type === 'command.type') && event.hasWriteAccess) {
        const kind =
          event.type === 'command.type'
            ? event.kind
            : ctx.kind && BUILDABLE_KINDS.has(ctx.kind)
              ? undefined
              : ('feature' as const);
        return {
          next: 'planning',
          ...(kind ? { kind } : {}),
          effects: [
            {
              type: 'supervisor',
              mode: 'plan',
              ...(event.type === 'command.replan' && event.note ? { note: event.note } : {}),
            },
            { type: 'status.sync' },
          ],
        };
      }
      return null;

    case 'escalated':
      if (event.type === 'budget.obsolete') {
        const effects: WorkItemEffect[] = [{ type: 'attention.clear' }];
        if (event.phase === 'planning' || event.phase === 'replanning')
          effects.push({ type: 'supervisor', mode: event.phase === 'planning' ? 'plan' : 'replan' });
        else if (event.phase === 'accepting') effects.push({ type: 'checker.run' });
        else effects.push({ type: 'tasks.recover_cost', reason: event.reason }, { type: 'schedule' });
        effects.push({ type: 'status.sync' });
        return { next: event.phase, pausedFrom: null, effects };
      }
      if (event.type === 'command.replan' && event.hasWriteAccess) {
        return {
          next: 'replanning',
          pausedFrom: null,
          effects: [
            { type: 'attention.clear' },
            { type: 'supervisor', mode: 'replan', note: event.note },
            { type: 'status.sync' },
          ],
        };
      }
      if (event.type === 'command.retry' && event.hasWriteAccess) {
        return {
          next: ctx.pausedFrom ?? 'in_progress',
          pausedFrom: null,
          effects: [
            { type: 'attention.clear' },
            { type: 'tasks.retry_escalated' },
            { type: 'schedule' },
            { type: 'status.sync' },
          ],
        };
      }
      if (event.type === 'escalation.obsolete') {
        return {
          next: ctx.pausedFrom ?? 'in_progress',
          pausedFrom: null,
          effects: [
            { type: 'attention.clear' },
            { type: 'tasks.redecide_escalated', reason: event.reason },
            { type: 'status.sync' },
          ],
        };
      }
      // Decision 0021: approve accepts the escalated tasks' work and lets the plan finish; it never integrates
      // past a task that is not accepted.
      if (event.type === 'command.approve' && event.hasWriteAccess) {
        const a = ctx.approval ?? { approvable: [], blocked: [], unfinished: [] };
        if (a.blocked.length) return null;
        if (a.approvable.length) {
          return {
            next: ctx.pausedFrom ?? 'in_progress',
            pausedFrom: null,
            effects: [
              { type: 'attention.clear' },
              { type: 'tasks.approve_escalated' },
              { type: 'status.sync' },
            ],
          };
        }
        if (a.unfinished.length) return null;
        return {
          next: 'accepting',
          pausedFrom: null,
          effects: [{ type: 'attention.clear' }, { type: 'integrate' }, { type: 'status.sync' }],
        };
      }
      return null;

    default:
      return null;
  }
}
