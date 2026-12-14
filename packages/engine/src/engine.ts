import {
  type Database,
  type TxContext,
  and,
  appendEvent,
  eq,
  plans,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import {
  type TaskEffect,
  type TaskEvent,
  type TaskState,
  type TaskTransition,
  transitionTask,
} from './task-machine';
import {
  type ApprovalState,
  type WorkItemEffect,
  type WorkItemEvent,
  type WorkItemTransition,
  type WorkKind,
  type WorkState,
  transitionWorkItem,
} from './work-item-machine';

/** Shared by the scheduler prefilter and transactional recheck. The candidate task is aliased p. */
export const promotableTask = sql`p.state = 'pending'
  and not exists (
    select 1 from unnest(p.depends_on) as d(key)
    where not exists (select 1 from tasks q where q.plan_id = p.plan_id and q.key = d.key and q.state = 'accepted'))`;

export type WorkItemRow = typeof workItems.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;

/** Turns semantic effects into jobs and outbox rows, inside the transaction that made the change. */
export interface EffectSink {
  workItem(
    tx: TxContext,
    a: { item: WorkItemRow; from: WorkState; event: WorkItemEvent; effects: WorkItemEffect[] },
  ): Promise<void>;
  task(
    tx: TxContext,
    a: {
      task: TaskRow;
      item: WorkItemRow;
      from: TaskState;
      event: TaskEvent;
      effects: TaskEffect[];
      transition: TaskTransition;
    },
  ): Promise<void>;
}

/**
 * What `/factory approve` on an escalated item would accept (docs/decisions/0021), from the active plan. An
 * escalated task is approvable when its latest run succeeded and no required check of that attempt failed.
 */
export async function approvalState(tx: Pick<TxContext, 'db'>, workItemId: string): Promise<ApprovalState> {
  const res = await tx.db.execute<{ key: string; state: string; approvable: boolean }>(sql`
    select t.key, t.state,
      coalesce(r.status = 'succeeded', false) and not exists (
        select 1 from checks c
        where c.task_id = t.id and c.cycle = t.cycle and not c.ok
          and c.created_at >= coalesce(r.started_at, 'epoch'::timestamptz)
          and coalesce(c.detail->>'required', 'true') <> 'false'
      ) as approvable
    from tasks t
    join plans p on p.id = t.plan_id and p.active
    left join lateral (
      select status, started_at from runs where task_id = t.id order by created_at desc limit 1
    ) r on true
    where t.work_item_id = ${workItemId}
    order by t.created_at, t.key`);
  const out: ApprovalState = { approvable: [], blocked: [], unfinished: [] };
  for (const r of res.rows) {
    if (r.state === 'escalated') (r.approvable ? out.approvable : out.blocked).push(r.key);
    else if (r.state !== 'accepted') out.unfinished.push(r.key);
  }
  return out;
}

export type EngineLogger = { info(obj: object, msg: string): void; debug(obj: object, msg: string): void };

const ENGINE_TASK_EFFECTS = new Set<TaskEffect['type']>([
  'dependents.unblock',
  'dependents.hold',
  'workitem.settle',
  'workitem.replan',
  'workitem.escalate',
]);

/**
 * engine.transition(): the only place a state column changes (section 5 invariants). Each call runs in
 * one transaction that updates the row with `where id = $1 and state = $2`, appends an events row and
 * lets the sink add jobs and outbox rows. Task effects that touch other rows cascade in the same transaction.
 */
export class Engine {
  constructor(
    private readonly pool: Database['pool'],
    private sink: EffectSink,
    private readonly log?: EngineLogger,
  ) {}

  setSink(sink: EffectSink): void {
    this.sink = sink;
  }

  private run<T>(tx: TxContext | undefined, fn: (tx: TxContext) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : withTx(this.pool, fn);
  }

  async workItem(
    id: string,
    event: WorkItemEvent,
    opts: { tx?: TxContext; duplicateAboveAuto?: boolean; data?: Record<string, unknown> } = {},
  ): Promise<{ from: WorkState; to: WorkState; item: WorkItemRow } | null> {
    return this.run(opts.tx, async (tx) => {
      const [item] = await tx.db.select().from(workItems).where(eq(workItems.id, id)).for('update');
      if (!item) throw new Error(`work item ${id} not found`);
      const from = item.state as WorkState;
      const answered =
        event.type === 'triage.routed'
          ? await tx.db.execute<{ n: number }>(sql`
              select count(*)::int as n from events where work_item_id = ${id} and type = 'work_item.state'
                and data->>'from' = 'needs_info' and data->>'event' in ('comment.added', 'wait.expired')`)
          : null;
      const approval =
        event.type === 'command.approve' && from === 'escalated' ? await approvalState(tx, id) : undefined;
      const t: WorkItemTransition | null = transitionWorkItem(
        {
          state: from,
          kind: item.kind as WorkKind | null,
          pausedFrom: item.pausedFrom as WorkState | null,
          duplicateAboveAuto: opts.duplicateAboveAuto,
          questionsAnswered: (answered?.rows[0]?.n ?? 0) > 0,
          approval,
        },
        event,
      );
      if (!t) {
        this.log?.debug({ work_item: id, state: from, event: event.type }, 'event ignored');
        return null;
      }
      const set: Partial<typeof workItems.$inferInsert> = { state: t.next, updatedAt: new Date() };
      if (t.pausedFrom !== undefined) set.pausedFrom = t.pausedFrom;
      if (t.kind !== undefined) set.kind = t.kind;
      const updated = await tx.db
        .update(workItems)
        .set(set)
        .where(and(eq(workItems.id, id), eq(workItems.state, from)))
        .returning();
      if (updated.length === 0) return null; // another worker moved it; caller reloads
      const row = updated[0]!;
      await appendEvent(tx.db, {
        projectId: row.projectId,
        workItemId: id,
        type: 'work_item.state',
        data: { from, to: t.next, event: event.type, ...opts.data },
      });
      this.log?.info({ work_item: id, from, to: t.next, event: event.type }, 'work item transition');
      await this.sink.workItem(tx, { item: row, from, event, effects: t.effects });
      return { from, to: t.next, item: row };
    });
  }

  async task(
    id: string,
    event: TaskEvent,
    opts: { tx?: TxContext; data?: Record<string, unknown> } = {},
  ): Promise<{ from: TaskState; to: TaskState; task: TaskRow } | null> {
    return this.run(opts.tx, async (tx) => {
      const [task] = await tx.db.select().from(tasks).where(eq(tasks.id, id)).for('update');
      if (!task) throw new Error(`task ${id} not found`);
      const from = task.state as TaskState;
      const t = transitionTask({ state: from, cycle: task.cycle }, event);
      if (!t) {
        this.log?.debug({ task: id, state: from, event: event.type }, 'event ignored');
        return null;
      }
      const set: Partial<typeof tasks.$inferInsert> = { state: t.next, updatedAt: new Date() };
      if (t.cycle !== undefined) set.cycle = t.cycle;
      if (t.addDependsOn?.length) set.dependsOn = [...new Set([...task.dependsOn, ...t.addDependsOn])];
      if (t.clearSession) set.sessionId = null;
      const updated = await tx.db
        .update(tasks)
        .set(set)
        .where(and(eq(tasks.id, id), eq(tasks.state, from)))
        .returning();
      if (updated.length === 0) return null;
      const row = updated[0]!;
      const [item] = await tx.db.select().from(workItems).where(eq(workItems.id, row.workItemId));
      await appendEvent(tx.db, {
        projectId: item!.projectId,
        workItemId: row.workItemId,
        taskId: id,
        type: 'task.state',
        data: { from, to: t.next, event: event.type, key: row.key, cycle: row.cycle, ...opts.data },
      });
      this.log?.info({ task: id, key: row.key, from, to: t.next, event: event.type }, 'task transition');
      await this.sink.task(tx, {
        task: row,
        item: item!,
        from,
        event,
        effects: t.effects.filter((e) => !ENGINE_TASK_EFFECTS.has(e.type)),
        transition: t,
      });
      for (const e of t.effects) await this.cascade(tx, row, e);
      return { from, to: t.next, task: row };
    });
  }

  /**
   * Settles the work item when every task of the plan is accepted: after the last acceptance, or right after a
   * replan that only carried accepted tasks over (decision 0012), when no task will transition again.
   */
  async settle(workItemId: string, planId: string, tx: TxContext): Promise<void> {
    const rows = await tx.db.select({ state: tasks.state }).from(tasks).where(eq(tasks.planId, planId));
    if (rows.length && rows.every((r) => r.state === 'accepted'))
      await this.workItem(workItemId, { type: 'task.settled', allAccepted: true }, { tx });
  }

  private async cascade(tx: TxContext, task: TaskRow, e: TaskEffect): Promise<void> {
    switch (e.type) {
      case 'dependents.unblock':
        await this.promoteReady(task.planId, tx);
        return;
      case 'dependents.hold': {
        // Docs/decisions/0028: dependents that have not started wait for the reopened task.
        const ready = await tx.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.planId, task.planId),
              eq(tasks.state, 'ready'),
              sql`${task.key} = any(${tasks.dependsOn})`,
            ),
          );
        for (const r of ready) await this.task(r.id, { type: 'deps.reopened' }, { tx });
        return;
      }
      case 'workitem.settle':
        await this.settle(task.workItemId, task.planId, tx);
        return;
      case 'workitem.replan':
        await this.workItem(
          task.workItemId,
          { type: 'task.replan_requested', reason: `${task.key}: ${e.reason}` },
          { tx },
        );
        return;
      case 'workitem.escalate':
        await this.workItem(
          task.workItemId,
          { type: 'task.escalated', reason: `${task.key}: ${e.reason}` },
          { tx },
        );
        return;
      default:
        return;
    }
  }

  /**
   * Section 5 invariant: a task is ready only when every key in depends_on is accepted in the same active
   * plan. Promotes every pending task of the plan that now qualifies.
   */
  async promoteReady(planId: string, tx?: TxContext): Promise<number> {
    return this.run(tx, async (t) => {
      const [plan] = await t.db.select({ active: plans.active }).from(plans).where(eq(plans.id, planId));
      if (!plan?.active) return 0;
      const ready = await t.db.execute<{ id: string }>(sql`
        select p.id from tasks p
        where p.plan_id = ${planId} and ${promotableTask}`);
      let n = 0;
      for (const r of ready.rows) if (await this.task(r.id, { type: 'deps.accepted' }, { tx: t })) n++;
      return n;
    });
  }
}
