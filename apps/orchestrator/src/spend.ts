import { type DbOrTx, eq, sql, workItems } from '@factory/db';

/** Docs/decisions/0064: a limit for comparisons; null (unlimited) never runs out. */
export const limitOf = (v: number | string | null | undefined): number =>
  v === null || v === undefined ? Number.POSITIVE_INFINITY : Number(v);

/** A reference for people: `$20.00`, or `not set`. */
export const limitText = (v: number | string | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(Number(v)) ? 'not set' : `$${Number(v).toFixed(2)}`;

/**
 * Section 5: spent_usd is the sum of run and judgment costs for the work item. Recomputed and stored. The budget is
 * Infinity when the work item's is unlimited (docs/decisions/0064).
 */
export async function refreshSpent(
  db: DbOrTx,
  workItemId: string,
): Promise<{ spent: number; budget: number }> {
  const r = await db.execute<{ spent: string }>(sql`
    select coalesce((select sum((usage->>'cost_usd')::numeric) from runs where work_item_id = ${workItemId}), 0)
         + coalesce((select sum(cost_usd) from judgments where work_item_id = ${workItemId}), 0) as spent`);
  const spent = Number(r.rows[0]?.spent ?? 0);
  const [row] = await db
    .update(workItems)
    .set({ spentUsd: spent.toFixed(4) })
    .where(eq(workItems.id, workItemId))
    .returning({ budget: workItems.budgetUsd });
  return { spent, budget: row ? limitOf(row.budget) : 0 };
}

/**
 * Recorded role spend on one task (`taskId`), or on one work item for a role without tasks.
 * Counts that role's runs only; it never gates execution (ADR 0108).
 */
export async function roleSpent(
  db: DbOrTx,
  a: { roleId: string; workItemId: string; taskId: string | null },
): Promise<number> {
  const task = a.taskId ? sql`task_id = ${a.taskId}` : sql`task_id is null`;
  const r = await db.execute<{ spent: string }>(sql`
    select coalesce(sum((usage->>'cost_usd')::numeric), 0) as spent from runs
    where work_item_id = ${a.workItemId} and role_id = ${a.roleId} and ${task}`);
  return Number(r.rows[0]?.spent ?? 0);
}

/** Run, judgment, role test-run and retro cost since local midnight in the project timezone (section 15). */
export async function spendToday(db: DbOrTx, projectId: string, timeZone: string): Promise<number> {
  const r = await db.execute<{ spent: string }>(sql`
    with midnight as (select (date_trunc('day', now() at time zone ${timeZone}) at time zone ${timeZone}) as t)
    select coalesce((select sum((r.usage->>'cost_usd')::numeric) from runs r join work_items w on w.id = r.work_item_id
                     where w.project_id = ${projectId} and r.created_at >= (select t from midnight)), 0)
         + coalesce((select sum(j.cost_usd) from judgments j where j.project_id = ${projectId} and j.created_at >= (select t from midnight)), 0)
         + coalesce((select sum((e.data->>'cost_usd')::numeric) from events e where e.project_id = ${projectId}
                     and e.type in ('role.test_run', 'role.retro', 'conversation.run') and e.created_at >= (select t from midnight)), 0) as spent`);
  return Number(r.rows[0]?.spent ?? 0);
}

/**
 * What a Claude session had cost before the next resume (docs/decisions/0030): its latest run's session_cost_usd, or,
 * for runs recorded before 0030, its cost_usd, which was then the session's running total.
 */
export async function sessionCostBefore(db: DbOrTx, sessionId: string | null): Promise<number | undefined> {
  if (!sessionId) return undefined;
  const r = await db.execute<{ usd: string | null }>(sql`
    select coalesce(usage->>'session_cost_usd', usage->>'cost_usd') as usd from runs
    where session_id = ${sessionId} and usage is not null order by created_at desc limit 1`);
  const usd = r.rows[0]?.usd;
  return usd == null ? undefined : Number(usd);
}

/** Cost references and recorded usage for logging only (ADR 0108). */
export async function runCostObservation(
  db: DbOrTx,
  a: {
    roleId: string;
    roleCapUsd: number | null;
    workItemId: string | null;
    taskId?: string | null;
    projectId: string;
    timeZone: string;
    dailyUsd: number | null;
  },
) {
  const { spent, budget } = a.workItemId
    ? await refreshSpent(db, a.workItemId)
    : { spent: 0, budget: Number.POSITIVE_INFINITY };
  return {
    roleReferenceUsd: a.roleCapUsd,
    roleSpentUsd: a.workItemId
      ? await roleSpent(db, { roleId: a.roleId, workItemId: a.workItemId, taskId: a.taskId ?? null })
      : 0,
    workItemReferenceUsd: Number.isFinite(budget) ? budget : null,
    workItemSpentUsd: spent,
    dailyReferenceUsd: a.dailyUsd,
    spentTodayUsd: await spendToday(db, a.projectId, a.timeZone),
  };
}

export function costObservationFields(
  c: Awaited<ReturnType<typeof runCostObservation>>,
): Record<string, unknown> {
  return {
    budget_policy: 'observe_only',
    role_reference_usd: c.roleReferenceUsd,
    role_spent_usd: c.roleSpentUsd,
    item_reference_usd: c.workItemReferenceUsd,
    item_spent_usd: c.workItemSpentUsd,
    daily_reference_usd: c.dailyReferenceUsd,
    spent_today_usd: c.spentTodayUsd,
  };
}
