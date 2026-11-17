// Section 6.2 (normative): task transitions.

export type TaskState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'checking'
  | 'deciding'
  | 'accepted'
  | 'rework'
  | 'escalated'
  | 'failed'
  | 'cancelled'
  | 'superseded'
  /** Docs/decisions/0080: a run deferred a call; the task waits for a person to allow or deny it. */
  | 'held'
  /** Docs/decisions/0083: a blocked report set a timer; the task waits for it (or `/factory wake`). */
  | 'waiting';

export const SETTLED_TASK_STATES: ReadonlySet<TaskState> = new Set([
  'accepted',
  'failed',
  'cancelled',
  'superseded',
]);
export const ACTIVE_TASK_STATES: ReadonlySet<TaskState> = new Set([
  'ready',
  'running',
  'checking',
  'deciding',
]);

export type ActAction = 'accept' | 'rework' | 'replan' | 'escalate' | 'abort' | 'retry' | 'recheck';

export type TaskEvent =
  | { type: 'deps.accepted' }
  | { type: 'slot.acquired' }
  | { type: 'run.succeeded' }
  /** Docs/decisions/0080: the run deferred a call matching the role's ask rules. */
  | { type: 'run.deferred' }
  /** Docs/decisions/0080: a person allowed or denied the held call; the next run resumes the session. */
  | { type: 'approval.decided' }
  /** Docs/decisions/0083: the run reported blocked with a wait the task may take. */
  | { type: 'run.waiting' }
  /** Docs/decisions/0083: the timer fired (or a person woke the task); the next run resumes the session. */
  | { type: 'timer.fired' }
  | { type: 'run.failed' | 'run.timeout' | 'run.invalid_output'; error: string }
  | { type: 'checks.done' }
  /** `owners`: for recheck, the keys of the reopened tasks the reporter now waits for (docs/decisions/0028). */
  | { type: 'act'; action: ActAction; reason: string; owners?: string[] }
  | { type: 'findings.reopen' }
  | { type: 'deps.reopened' }
  | { type: 'merge.conflict'; files: string[] }
  | { type: 'command.retry' }
  | { type: 'command.approve' }
  /**
   * Docs/decisions/0066: what escalated the task no longer applies (a retired check failed it). Act decides again on
   * the same run, with today's rules; nothing reruns.
   */
  | { type: 'escalation.obsolete'; reason: string }
  | { type: 'cancel' }
  | { type: 'supersede' };

export type TaskEffect =
  | { type: 'harness.run'; resume: boolean }
  | { type: 'checks.run' }
  | { type: 'act.decide' }
  | { type: 'merge' }
  | { type: 'subissue.close' }
  | { type: 'dependents.unblock' }
  | { type: 'dependents.hold' }
  | { type: 'subissue.reopen' }
  | { type: 'workitem.replan'; reason: string }
  | { type: 'workitem.escalate'; reason: string }
  | { type: 'workitem.settle' }
  | { type: 'comment.phase'; phase: 'do' | 'check' | 'act' }
  | { type: 'comment.escalation'; reason: string }
  | { type: 'schedule' }
  | { type: 'run.kill' }
  /** Docs/decisions/0080: ask people about the held call (comment, attention). */
  | { type: 'approval.ask' }
  /** Docs/decisions/0080: the task ended while its call was held; the approval is cancelled. */
  | { type: 'approval.cancel' }
  /** Docs/decisions/0083: tell people until when the task waits, and why. */
  | { type: 'timer.set' }
  /** Docs/decisions/0083: the task ended while it waited; its timer is cancelled. */
  | { type: 'timer.cancel' };

export type TaskContext = { state: TaskState; cycle: number };
export type TaskTransition = {
  next: TaskState;
  effects: TaskEffect[];
  /** New cycle number (rework increments it). */
  cycle?: number;
  /** Clear the stored session so the next run starts fresh (retry). */
  clearSession?: boolean;
  /** Keys added to depends_on (a recheck waits for the tasks it reopened). */
  addDependsOn?: string[];
};

export function transitionTask(ctx: TaskContext, event: TaskEvent): TaskTransition | null {
  // A held or waiting task has no run to kill; its approval or timer is cancelled instead (0080, 0083).
  const end: TaskEffect[] =
    ctx.state === 'held'
      ? [{ type: 'approval.cancel' }]
      : ctx.state === 'waiting'
        ? [{ type: 'timer.cancel' }]
        : [{ type: 'run.kill' }];
  if (event.type === 'cancel' && !SETTLED_TASK_STATES.has(ctx.state)) {
    return { next: 'cancelled', effects: end };
  }
  if (event.type === 'supersede' && !SETTLED_TASK_STATES.has(ctx.state)) {
    return { next: 'superseded', effects: end };
  }
  switch (ctx.state) {
    case 'pending':
      return event.type === 'deps.accepted' ? { next: 'ready', effects: [{ type: 'schedule' }] } : null;
    case 'ready':
      // Docs/decisions/0028: a dependency was reopened before this task started.
      if (event.type === 'deps.reopened') return { next: 'pending', effects: [] };
      return event.type === 'slot.acquired'
        ? {
            next: 'running',
            effects: [
              { type: 'harness.run', resume: ctx.cycle > 1 },
              { type: 'comment.phase', phase: 'do' },
            ],
          }
        : null;
    case 'running':
      if (event.type === 'run.succeeded') return { next: 'checking', effects: [{ type: 'checks.run' }] };
      if (event.type === 'run.deferred') return { next: 'held', effects: [{ type: 'approval.ask' }] };
      if (event.type === 'run.waiting') return { next: 'waiting', effects: [{ type: 'timer.set' }] };
      if (
        event.type === 'run.failed' ||
        event.type === 'run.timeout' ||
        event.type === 'run.invalid_output'
      ) {
        return { next: 'deciding', effects: [{ type: 'act.decide' }] };
      }
      return null;
    case 'checking':
      return event.type === 'checks.done'
        ? { next: 'deciding', effects: [{ type: 'comment.phase', phase: 'check' }, { type: 'act.decide' }] }
        : null;
    case 'deciding':
      if (event.type === 'merge.conflict') {
        // Section 11.3: a merge conflict on accept sends the task back as rework (no cycle limit, 0063).
        return {
          next: 'ready',
          cycle: ctx.cycle + 1,
          effects: [{ type: 'comment.phase', phase: 'act' }, { type: 'schedule' }],
        };
      }
      if (event.type !== 'act') return null;
      switch (event.action) {
        case 'accept':
          return {
            next: 'accepted',
            effects: [
              { type: 'comment.phase', phase: 'act' },
              { type: 'subissue.close' },
              { type: 'dependents.unblock' },
              { type: 'workitem.settle' },
            ],
          };
        case 'rework':
          return {
            next: 'ready',
            cycle: ctx.cycle + 1,
            effects: [{ type: 'comment.phase', phase: 'act' }, { type: 'schedule' }],
          };
        case 'retry':
          return {
            next: 'ready',
            clearSession: true,
            effects: [{ type: 'comment.phase', phase: 'act' }, { type: 'schedule' }],
          };
        case 'replan':
          // The task is superseded when the new plan is applied.
          return {
            next: 'deciding',
            effects: [
              { type: 'comment.phase', phase: 'act' },
              { type: 'workitem.replan', reason: event.reason },
            ],
          };
        case 'escalate':
          return {
            next: 'escalated',
            effects: [
              { type: 'comment.phase', phase: 'act' },
              { type: 'comment.escalation', reason: event.reason },
              { type: 'workitem.escalate', reason: event.reason },
            ],
          };
        case 'recheck':
          // Docs/decisions/0028 (F1): the owners were reopened; this task checks again once they are accepted.
          return {
            next: 'pending',
            cycle: ctx.cycle + 1,
            addDependsOn: event.owners ?? [],
            effects: [{ type: 'comment.phase', phase: 'act' }],
          };
        case 'abort':
          return {
            next: 'failed',
            effects: [
              { type: 'comment.phase', phase: 'act' },
              { type: 'workitem.escalate', reason: event.reason },
            ],
          };
      }
      return null;
    case 'accepted':
      // Docs/decisions/0028: another task found a problem in this work. Its session resumes with the findings.
      if (event.type === 'findings.reopen')
        return {
          next: 'ready',
          cycle: ctx.cycle + 1,
          effects: [{ type: 'subissue.reopen' }, { type: 'dependents.hold' }, { type: 'schedule' }],
        };
      return null;
    case 'escalated':
      if (event.type === 'command.retry')
        return { next: 'ready', clearSession: true, effects: [{ type: 'schedule' }] };
      // Decision 0021: the Act job reads this transition from the ledger and accepts as a human decision.
      if (event.type === 'command.approve') return { next: 'deciding', effects: [{ type: 'act.decide' }] };
      if (event.type === 'escalation.obsolete')
        return { next: 'deciding', effects: [{ type: 'act.decide' }] };
      return null;
    case 'held':
      // Docs/decisions/0080: the same cycle and session; the next run resumes it with the decision.
      return event.type === 'approval.decided' ? { next: 'ready', effects: [{ type: 'schedule' }] } : null;
    case 'waiting':
      // Docs/decisions/0083: the same cycle and session; the next run resumes it with the wake-up note.
      return event.type === 'timer.fired' ? { next: 'ready', effects: [{ type: 'schedule' }] } : null;
    default:
      return null;
  }
}
