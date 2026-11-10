// Docs/decisions/0066: a work item's PDCA timing, read from its transitions and runs.
import { and, asc, eq, plans, runs, sql, tasks, workItems } from '@factory/db';
import { type WorkItemTiming, pdcaTiming } from '@factory/engine';
import type { AppContext } from './context';

export async function workItemTiming(ctx: AppContext, id: string): Promise<WorkItemTiming | null> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, id));
  if (!item) return null;
  const ev = await ctx.db.execute<{
    type: string;
    task_id: string | null;
    run_id: string | null;
    data: Record<string, unknown>;
    created_at: Date | string;
  }>(sql`
    select type, task_id, run_id, data, created_at from events
    where work_item_id = ${id} and type in ('work_item.state', 'task.state', 'run.started', 'run.finished')
    order by id`);
  const at = (v: Date | string) => (v instanceof Date ? v : new Date(v));
  const labels = new Map<string, string>();
  const wrapUps = new Map<string, string>();
  for (const e of ev.rows) {
    if (e.type === 'run.started' && e.run_id && typeof e.data.label === 'string')
      labels.set(e.run_id, e.data.label);
    if (e.type === 'run.finished' && e.run_id && typeof e.data.wrap_up === 'string')
      wrapUps.set(e.run_id, e.data.wrap_up);
  }
  // Tasks of every plan version: a replan supersedes tasks, and their time still counts.
  const taskRows = await ctx.db
    .select({
      id: tasks.id,
      key: tasks.key,
      role: tasks.roleId,
      state: tasks.state,
      cycle: tasks.cycle,
      createdAt: tasks.createdAt,
      version: plans.version,
    })
    .from(tasks)
    .innerJoin(plans, eq(plans.id, tasks.planId))
    .where(and(eq(tasks.workItemId, id)))
    .orderBy(asc(plans.version), asc(tasks.createdAt));
  const versions = new Set(taskRows.map((t) => t.version));
  const runRows = await ctx.db
    .select()
    .from(runs)
    .where(eq(runs.workItemId, id))
    .orderBy(asc(runs.createdAt));
  return pdcaTiming({
    item: { createdAt: item.createdAt, state: item.state },
    itemEvents: ev.rows
      .filter((e) => e.type === 'work_item.state')
      .map((e) => ({ at: at(e.created_at), from: String(e.data.from), to: String(e.data.to) })),
    tasks: taskRows.map((t) => ({
      id: t.id,
      key: versions.size > 1 ? `${t.key} (plan v${t.version})` : t.key,
      role: t.role,
      state: t.state,
      cycle: t.cycle,
      createdAt: t.createdAt,
    })),
    taskEvents: ev.rows
      .filter((e) => e.type === 'task.state' && e.task_id)
      .map((e) => ({
        taskId: e.task_id!,
        at: at(e.created_at),
        from: String(e.data.from),
        to: String(e.data.to),
        cycle: Number(e.data.cycle ?? 1),
      })),
    runs: runRows.map((r) => ({
      id: r.id,
      taskId: r.taskId,
      kind: r.kind,
      role: r.roleId,
      label: labels.get(r.id) ?? null,
      cycle: r.cycle,
      status: r.status,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      wrapUp: wrapUps.get(r.id) ?? null,
    })),
    now: new Date(),
  });
}
