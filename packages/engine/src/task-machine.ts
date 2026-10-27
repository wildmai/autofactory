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
  | 'superseded';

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
  | { type: 'run.failed' | 'run.timeout' | 'run.invalid_output'; error: string }
  | { type: 'checks.done' }
  /** `owners`: for recheck, the keys of the reopened tasks the reporter now waits for (docs/decisions/0028). */
  | { type: 'act'; action: ActAction; reason: string; owners?: string[] }
  | { type: 'findings.reopen' }
  | { type: 'deps.reopened' }
  | { type: 'merge.conflict'; files: string[] }
  | { type: 'command.retry' }
  | { type: 'command.approve' }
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
  | { type: 'run.kill' };

export type TaskContext = { state: TaskState; cycle: number; maxCycles: number };
export type TaskTransition = {
  next: TaskState;
  effects: TaskEffect[];
  /** New cycle number (rework increments it). */
  cycle?: number;
  /** Clear the stored session so the next run starts fresh (retry). */
  clearSession?: boolean;
  /** New max_cycles: a reopen or a recheck adds the cycle it uses (docs/decisions/0028). */
  maxCycles?: number;
  /** Keys added to depends_on (a recheck waits for the tasks it reopened). */
  addDependsOn?: string[];
};

export function transitionTask(ctx: TaskContext, event: TaskEvent): TaskTransition | null {
  if (event.type === 'cancel' && !SETTLED_TASK_STATES.has(ctx.state)) {
    return { next: 'cancelled', effects: [{ type: 'run.kill' }] };
  }
  if (event.type === 'supersede' && !SETTLED_TASK_STATES.has(ctx.state)) {
    return { next: 'superseded', effects: [{ type: 'run.kill' }] };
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
        // Section 11.3: a merge conflict on accept sends the task back as rework.
        if (ctx.cycle >= ctx.maxCycles) {
          const reason = `Merge conflict in ${event.files.join(', ')} and no cycles left`;
          return {
            next: 'escalated',
            effects: [
              { type: 'comment.escalation', reason },
              { type: 'workitem.escalate', reason },
            ],
          };
        }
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
            maxCycles: ctx.maxCycles + 1,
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
      // Docs/decisions/0028: another task found a problem in this work. Its session resumes with the findings, and
      // the cycle it uses does not count against the ones its accepted work used.
      if (event.type === 'findings.reopen')
        return {
          next: 'ready',
          cycle: ctx.cycle + 1,
          maxCycles: ctx.maxCycles + 1,
          effects: [{ type: 'subissue.reopen' }, { type: 'dependents.hold' }, { type: 'schedule' }],
        };
      return null;
    case 'escalated':
      if (event.type === 'command.retry')
        return { next: 'ready', clearSession: true, effects: [{ type: 'schedule' }] };
      // Decision 0021: the Act job reads this transition from the ledger and accepts as a human decision.
      if (event.type === 'command.approve') return { next: 'deciding', effects: [{ type: 'act.decide' }] };
      return null;
    default:
      return null;
  }
}
