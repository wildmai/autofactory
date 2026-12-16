import { describe, expect, it } from 'vitest';
import { type TaskContext, type TaskEvent, transitionTask } from '../src/task-machine';
import {
  type WorkItemContext,
  type WorkItemEvent,
  type WorkState,
  transitionWorkItem,
} from '../src/work-item-machine';

const routed = (over: Partial<Extract<WorkItemEvent, { type: 'triage.routed' }>> = {}): WorkItemEvent => ({
  type: 'triage.routed',
  route: 'auto',
  kind: 'feature',
  readiness: 4,
  duplicateOf: null,
  reason: 'r',
  ...over,
});
const w = (state: WorkState, extra: Partial<WorkItemContext> = {}): WorkItemContext => ({
  state,
  pausedFrom: null,
  ...extra,
});
const types = (r: ReturnType<typeof transitionWorkItem>) =>
  r?.effects.map((e) =>
    'mode' in e ? `${e.type}:${e.mode}` : 'template' in e ? `comment:${e.template}` : e.type,
  );

describe('work item transitions (section 6.1)', () => {
  const rows: Array<[string, WorkItemContext, WorkItemEvent, WorkState | null, string[]?]> = [
    [
      'received → triaging',
      w('received'),
      { type: 'intake.accepted' },
      'triaging',
      ['judge', 'comment:picked_up', 'status.sync'],
    ],
    [
      'triage auto, buildable, readiness 3',
      w('triaging'),
      routed({ readiness: 3 }),
      'planning',
      ['supervisor:plan', 'comment:triaged', 'status.sync'],
    ],
    ['triage auto, question kind', w('triaging'), routed({ kind: 'question' }), 'planning'],
    [
      'triage auto, readiness 2',
      w('triaging'),
      routed({ readiness: 2 }),
      'needs_info',
      ['analyst.clarify', 'comment:triaged', 'status.sync'],
    ],
    [
      'triage auto, readiness 2 after answered questions',
      w('triaging', { questionsAnswered: true }),
      routed({ readiness: 2 }),
      'planning',
      ['supervisor:plan', 'comment:triaged', 'status.sync'],
    ],
    [
      'triage auto, out of scope',
      w('triaging'),
      routed({ kind: 'out_of_scope', readiness: 5 }),
      'rejected',
      ['comment:rejected', 'status.sync'],
    ],
    [
      'triage auto, confident duplicate',
      w('triaging', { duplicateAboveAuto: true }),
      routed({ duplicateOf: 'GH #3' }),
      'rejected',
    ],
    [
      'triage auto, unconfident duplicate',
      w('triaging', { duplicateAboveAuto: false }),
      routed({ duplicateOf: 'GH #3' }),
      'planning',
    ],
    ['triage supervisor', w('triaging'), routed({ route: 'supervisor' }), 'triaging', ['supervisor:triage']],
    [
      'triage human',
      w('triaging'),
      routed({ route: 'human' }),
      'awaiting_human',
      ['attention', 'comment:triaged', 'comment:ask_type', 'status.sync'],
    ],
    [
      'needs_info + human comment',
      w('needs_info'),
      { type: 'comment.added', authorIsBot: false },
      'triaging',
      ['judge', 'status.sync'],
    ],
    ['needs_info + bot comment', w('needs_info'), { type: 'comment.added', authorIsBot: true }, null],
    ['needs_info + wait expired (0060)', w('needs_info'), { type: 'wait.expired' }, 'triaging'],
    ['awaiting approval + wait expired', w('awaiting_approval'), { type: 'wait.expired' }, null],
    [
      'awaiting_human + type (writer)',
      w('awaiting_human'),
      { type: 'command.type', kind: 'bug', hasWriteAccess: true },
      'planning',
    ],
    [
      'awaiting_human + approve (writer)',
      w('awaiting_human'),
      { type: 'command.approve', hasWriteAccess: true },
      'planning',
    ],
    [
      'awaiting_human + approve (no access)',
      w('awaiting_human'),
      { type: 'command.approve', hasWriteAccess: false },
      null,
    ],
    [
      'planning + plan.valid',
      w('planning'),
      { type: 'plan.valid' },
      'in_progress',
      ['plan.apply', 'schedule', 'status.sync'],
    ],
    [
      'planning + invalid plan: the supervisor job gave up, so it escalates (0063)',
      w('planning'),
      { type: 'plan.invalid', attempt: 1, errors: ['x'] },
      'escalated',
    ],
    [
      'planning + invalid plan after many attempts',
      w('planning'),
      { type: 'plan.invalid', attempt: 9, errors: ['x'] },
      'escalated',
    ],
    [
      'planning + nothing to change (0045)',
      w('planning'),
      { type: 'plan.no_change', reason: 'site/404.html:39 already links home' },
      'rejected',
      ['comment:no_change', 'status.sync'],
    ],
    [
      'replanning + nothing to change (0045)',
      w('replanning'),
      { type: 'plan.no_change', reason: 'the bug does not reproduce' },
      'rejected',
      ['attention.clear', 'subissues.close', 'comment:no_change', 'status.sync'],
    ],
    [
      'in_progress + all accepted',
      w('in_progress'),
      { type: 'task.settled', allAccepted: true },
      'accepting',
      ['integrate', 'status.sync'],
    ],
    ['in_progress + not all accepted', w('in_progress'), { type: 'task.settled', allAccepted: false }, null],
    [
      'in_progress + replan requested',
      w('in_progress'),
      { type: 'task.replan_requested', reason: 'r' },
      'replanning',
      ['supervisor:replan', 'status.sync'],
    ],
    ['in_progress + task escalated', w('in_progress'), { type: 'task.escalated', reason: 'r' }, 'escalated'],
    ['replanning + plan.valid', w('replanning'), { type: 'plan.valid' }, 'in_progress'],
    [
      'accepting + pr.ready',
      w('accepting'),
      { type: 'pr.ready' },
      'awaiting_approval',
      ['comment:approval', 'attention', 'status.sync'],
    ],
    [
      'accepting + answer.posted (question)',
      w('accepting'),
      { type: 'answer.posted' },
      'done',
      ['attention.clear', 'subissues.close', 'status.sync'],
    ],
    ['in_progress + answer.posted', w('in_progress'), { type: 'answer.posted' }, null],
    [
      'accepting + integration.passed runs the checker (0029)',
      w('accepting'),
      { type: 'integration.passed' },
      'accepting',
      ['checker.run'],
    ],
    ['accepting + check.retry (C0)', w('accepting'), { type: 'check.retry' }, 'accepting', ['checker.run']],
    [
      'accepting + check.prepare (C5, 0131)',
      w('accepting'),
      { type: 'check.prepare' },
      'accepting',
      ['integrate'],
    ],
    [
      'accepting + check.reopen (C2)',
      w('accepting'),
      { type: 'check.reopen', reason: 'r' },
      'in_progress',
      ['comment:check', 'status.sync'],
    ],
    [
      'accepting + check.replan (C3)',
      w('accepting'),
      { type: 'check.replan', note: 'n' },
      'replanning',
      ['comment:check', 'supervisor:replan', 'status.sync'],
    ],
    [
      'accepting + integration.failed (C4)',
      w('accepting'),
      { type: 'integration.failed', reason: 'r' },
      'escalated',
      ['attention', 'comment:escalation', 'status.sync'],
    ],
    ['in_progress + check.reopen', w('in_progress'), { type: 'check.reopen', reason: 'r' }, null],
    [
      'awaiting_approval + approve',
      w('awaiting_approval'),
      { type: 'command.approve', hasWriteAccess: true },
      'done',
      ['attention.clear', 'subissues.close', 'comment:done', 'status.sync'],
    ],
    [
      'awaiting_approval + pr.merged',
      w('awaiting_approval'),
      { type: 'pr.merged', hasWriteAccess: true },
      'done',
    ],
    [
      'awaiting_approval + pr.closed: a person said no to the PR (0050)',
      w('awaiting_approval'),
      { type: 'pr.closed' },
      'rejected',
      ['attention.clear', 'subissues.close', 'comment:pr_closed', 'status.sync'],
    ],
    ['in_progress + pr.closed is ignored', w('in_progress'), { type: 'pr.closed' }, null],
    [
      'legacy budget.exceeded is ignored (0108)',
      w('in_progress'),
      { type: 'budget.exceeded', reason: 'r' },
      null,
    ],
    [
      'any open + stalled: escalated like a budget stop, retry goes back (0033)',
      w('planning'),
      { type: 'stalled', reason: 'r' },
      'escalated',
      ['runs.pause', 'attention', 'comment:escalation', 'status.sync'],
    ],
    ['any open + pause', w('planning'), { type: 'command.pause' }, 'paused'],
    ['paused + resume', w('paused', { pausedFrom: 'planning' }), { type: 'command.resume' }, 'planning'],
    [
      'any open + stop',
      w('in_progress'),
      { type: 'command.stop' },
      'cancelled',
      ['runs.kill', 'comment:cancelled', 'attention.clear', 'status.sync'],
    ],
    ['any open + issue closed', w('needs_info'), { type: 'issue.closed' }, 'cancelled'],
    [
      "any open + claim lost: no comment or status on the other factory's issue (0033)",
      w('in_progress'),
      { type: 'claim.lost', reason: 'claimed by factory b' },
      'cancelled',
      ['runs.kill', 'attention.clear'],
    ],
    ['terminal + stop is ignored', w('done'), { type: 'command.stop' }, null],
    [
      'escalated + replan',
      w('escalated', { pausedFrom: 'in_progress' }),
      { type: 'command.replan', hasWriteAccess: true, note: 'n' },
      'replanning',
    ],
    [
      'escalated + retry → previous',
      w('escalated', { pausedFrom: 'in_progress' }),
      { type: 'command.retry', hasWriteAccess: true },
      'in_progress',
      ['attention.clear', 'tasks.retry_escalated', 'schedule', 'status.sync'],
    ],
    [
      'escalated + approve, escalated task can be accepted → previous (0021)',
      w('escalated', {
        pausedFrom: 'in_progress',
        approval: { approvable: ['be'], blocked: [], unfinished: ['qa'] },
      }),
      { type: 'command.approve', hasWriteAccess: true },
      'in_progress',
      ['attention.clear', 'tasks.approve_escalated', 'status.sync'],
    ],
    [
      'escalated + approve, an escalated task failed → refused (0021)',
      w('escalated', {
        pausedFrom: 'in_progress',
        approval: { approvable: ['be'], blocked: ['qa'], unfinished: [] },
      }),
      { type: 'command.approve', hasWriteAccess: true },
      null,
    ],
    [
      'escalated + approve, tasks unfinished and none escalated → refused (0021)',
      w('escalated', {
        pausedFrom: 'in_progress',
        approval: { approvable: [], blocked: [], unfinished: ['qa'] },
      }),
      { type: 'command.approve', hasWriteAccess: true },
      null,
    ],
    [
      'escalated + approve, every task accepted → accepting',
      w('escalated', {
        pausedFrom: 'in_progress',
        approval: { approvable: [], blocked: [], unfinished: [] },
      }),
      { type: 'command.approve', hasWriteAccess: true },
      'accepting',
      ['attention.clear', 'integrate', 'status.sync'],
    ],
    [
      'rejected + replan (writer) plans the item (0036)',
      w('rejected', { kind: 'feature' }),
      { type: 'command.replan', hasWriteAccess: true, note: 'GH #112 was closed by me' },
      'planning',
      ['supervisor:plan', 'status.sync'],
    ],
    [
      'rejected + type (writer) plans the item (0036)',
      w('rejected', { kind: 'out_of_scope' }),
      { type: 'command.type', kind: 'bug', hasWriteAccess: true },
      'planning',
    ],
    [
      'rejected + replan (no write access)',
      w('rejected'),
      { type: 'command.replan', hasWriteAccess: false, note: '' },
      null,
    ],
    ['rejected + comment', w('rejected'), { type: 'comment.added', authorIsBot: false }, null],
    ['wrong event is ignored', w('received'), { type: 'plan.valid' }, null],
  ];
  it.each(rows)('%s', (_name, ctx, event, next, effects) => {
    const r = transitionWorkItem(ctx, event);
    expect(r?.next ?? null).toBe(next);
    if (effects) expect(types(r)).toEqual(effects);
  });

  it('saves paused_from on pause and clears it on resume', () => {
    expect(transitionWorkItem(w('in_progress'), { type: 'command.pause' })!.pausedFrom).toBe('in_progress');
    expect(
      transitionWorkItem(w('paused', { pausedFrom: 'in_progress' }), { type: 'command.resume' })!.pausedFrom,
    ).toBeNull();
  });

  it('a reopened rejection passes the note and keeps a buildable kind, else becomes a feature (0036)', () => {
    const replan = { type: 'command.replan', hasWriteAccess: true, note: 'go' } as const;
    const kept = transitionWorkItem(w('rejected', { kind: 'bug' }), replan)!;
    expect(kept.kind).toBeUndefined();
    expect(kept.effects[0]).toEqual({ type: 'supervisor', mode: 'plan', note: 'go' });
    expect(transitionWorkItem(w('rejected', { kind: 'out_of_scope' }), replan)!.kind).toBe('feature');
    expect(
      transitionWorkItem(w('rejected'), { type: 'command.type', kind: 'docs', hasWriteAccess: true })!.kind,
    ).toBe('docs');
  });

  it('records the triage kind', () => {
    expect(transitionWorkItem(w('triaging'), routed({ kind: 'bug' }))!.kind).toBe('bug');
  });
});

describe('task transitions (section 6.2)', () => {
  const t = (state: TaskContext['state'], cycle = 1): TaskContext => ({ state, cycle });
  const act = (action: Extract<TaskEvent, { type: 'act' }>['action']): TaskEvent => ({
    type: 'act',
    action,
    reason: 'r',
  });
  const rows: Array<[string, TaskContext, TaskEvent, TaskContext['state'] | null, string[]?]> = [
    ['pending → ready', t('pending'), { type: 'deps.accepted' }, 'ready'],
    ['ready → running', t('ready'), { type: 'slot.acquired' }, 'running', ['harness.run', 'comment.phase']],
    ['running → checking', t('running'), { type: 'run.succeeded' }, 'checking', ['checks.run']],
    ['running + failed', t('running'), { type: 'run.failed', error: 'x' }, 'deciding', ['act.decide']],
    ['running + timeout', t('running'), { type: 'run.timeout', error: 'x' }, 'deciding'],
    ['running + invalid', t('running'), { type: 'run.invalid_output', error: 'x' }, 'deciding'],
    [
      'checking → deciding',
      t('checking'),
      { type: 'checks.done' },
      'deciding',
      ['comment.phase', 'act.decide'],
    ],
    [
      'accept',
      t('deciding'),
      act('accept'),
      'accepted',
      ['comment.phase', 'subissue.close', 'dependents.unblock', 'workitem.settle'],
    ],
    ['rework', t('deciding'), act('rework'), 'ready'],
    ['retry', t('deciding'), act('retry'), 'ready'],
    ['replan', t('deciding'), act('replan'), 'deciding', ['comment.phase', 'workitem.replan']],
    [
      'escalate',
      t('deciding'),
      act('escalate'),
      'escalated',
      ['comment.phase', 'comment.escalation', 'workitem.escalate'],
    ],
    ['abort', t('deciding'), act('abort'), 'failed'],
    ['merge conflict → rework', t('deciding', 1), { type: 'merge.conflict', files: ['a'] }, 'ready'],
    [
      'merge conflict in a late cycle → rework (0063)',
      t('deciding', 30),
      { type: 'merge.conflict', files: ['a'] },
      'ready',
    ],
    ['escalated + retry', t('escalated'), { type: 'command.retry' }, 'ready'],
    [
      'escalated + approve → deciding (0021)',
      t('escalated'),
      { type: 'command.approve' },
      'deciding',
      ['act.decide'],
    ],
    ['supersede an unfinished task', t('running'), { type: 'supersede' }, 'superseded', ['run.kill']],
    ['accepted is never superseded', t('accepted'), { type: 'supersede' }, null],
    ['cancel', t('ready'), { type: 'cancel' }, 'cancelled'],
    // docs/decisions/0028
    ['recheck → pending', t('deciding'), act('recheck'), 'pending', ['comment.phase']],
    [
      'accepted + findings.reopen → ready',
      t('accepted'),
      { type: 'findings.reopen' },
      'ready',
      ['subissue.reopen', 'dependents.hold', 'schedule'],
    ],
    ['ready + deps.reopened → pending', t('ready'), { type: 'deps.reopened' }, 'pending'],
    ['findings.reopen only reopens accepted work', t('running'), { type: 'findings.reopen' }, null],
    // docs/decisions/0080
    ['running + deferred → held', t('running'), { type: 'run.deferred' }, 'held', ['approval.ask']],
    ['held + decided → ready, same cycle', t('held', 2), { type: 'approval.decided' }, 'ready', ['schedule']],
    ['a decision only moves a held task', t('running'), { type: 'approval.decided' }, null],
    ['held waits: no run event moves it', t('held'), { type: 'run.succeeded' }, null],
    [
      'cancel a held task: its approval, no run to kill',
      t('held'),
      { type: 'cancel' },
      'cancelled',
      ['approval.cancel'],
    ],
    ['supersede a held task', t('held'), { type: 'supersede' }, 'superseded', ['approval.cancel']],
    // docs/decisions/0083
    ['running + waiting → waiting', t('running'), { type: 'run.waiting' }, 'waiting', ['timer.set']],
    ['waiting + fired → ready, same cycle', t('waiting', 2), { type: 'timer.fired' }, 'ready', ['schedule']],
    ['a timer only moves a waiting task', t('held'), { type: 'timer.fired' }, null],
    ['waiting: no run event moves it', t('waiting'), { type: 'run.succeeded' }, null],
    [
      'cancel a waiting task: its timer, no run to kill',
      t('waiting'),
      { type: 'cancel' },
      'cancelled',
      ['timer.cancel'],
    ],
    ['supersede a waiting task', t('waiting'), { type: 'supersede' }, 'superseded', ['timer.cancel']],
  ];
  it.each(rows)('%s', (_name, ctx, event, next, effects) => {
    const r = transitionTask(ctx, event);
    expect(r?.next ?? null).toBe(next);
    if (effects) expect(r!.effects.map((e) => e.type)).toEqual(effects);
  });

  it('rework increments the cycle and keeps the session; retry keeps the cycle with a fresh session', () => {
    expect(transitionTask(t('deciding', 2), act('rework'))).toMatchObject({ cycle: 3 });
    expect(transitionTask(t('deciding', 2), act('rework'))!.clearSession).toBeUndefined();
    expect(transitionTask(t('deciding', 2), act('retry'))).toMatchObject({ clearSession: true });
    expect(transitionTask(t('deciding', 2), act('retry'))!.cycle).toBeUndefined();
  });

  it('a reopen and a recheck each start a new cycle and keep the session (0028)', () => {
    const reopen = transitionTask(t('accepted', 3), { type: 'findings.reopen' })!;
    expect(reopen).toMatchObject({ cycle: 4 });
    expect(reopen.clearSession).toBeUndefined();
    const recheck = transitionTask(t('deciding', 1), {
      type: 'act',
      action: 'recheck',
      reason: 'r',
      owners: ['be'],
    })!;
    expect(recheck).toMatchObject({ cycle: 2, addDependsOn: ['be'] });
    expect(recheck.clearSession).toBeUndefined();
  });

  it('a held task goes back to ready in its cycle, keeping the session (0080)', () => {
    const r = transitionTask(t('held', 2), { type: 'approval.decided' })!;
    expect(r.cycle).toBeUndefined();
    expect(r.clearSession).toBeUndefined();
  });

  it('resumes the session on rework cycles', () => {
    expect(transitionTask(t('ready', 1), { type: 'slot.acquired' })!.effects[0]).toEqual({
      type: 'harness.run',
      resume: false,
    });
    expect(transitionTask(t('ready', 2), { type: 'slot.acquired' })!.effects[0]).toEqual({
      type: 'harness.run',
      resume: true,
    });
  });
});

describe('escalation.obsolete (docs/decisions/0066)', () => {
  const reason = 'The change-size limit no longer exists.';

  it('sends an escalated item back to where it was and its escalated tasks to Act again', () => {
    const t = transitionWorkItem({ state: 'escalated', pausedFrom: 'in_progress' } as WorkItemContext, {
      type: 'escalation.obsolete',
      reason,
    });
    expect(t).toMatchObject({ next: 'in_progress', pausedFrom: null });
    expect(t!.effects).toContainEqual({ type: 'tasks.redecide_escalated', reason });
    expect(t!.effects).toContainEqual({ type: 'attention.clear' });
    // Only an escalated item.
    expect(
      transitionWorkItem({ state: 'in_progress' } as WorkItemContext, {
        type: 'escalation.obsolete',
        reason,
      }),
    ).toBeNull();
  });

  it('decides an escalated task again on its run, without a new run or cycle', () => {
    const t = transitionTask({ state: 'escalated', cycle: 2 }, { type: 'escalation.obsolete', reason });
    expect(t).toEqual({ next: 'deciding', effects: [{ type: 'act.decide' }] });
    expect(transitionTask({ state: 'ready', cycle: 2 }, { type: 'escalation.obsolete', reason })).toBeNull();
  });
});
