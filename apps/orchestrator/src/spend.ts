import { type DbOrTx, eq, sql, workItems } from '@factory/db';

/** Section 5: spent_usd is the sum of run and judgment costs for the work item. Recomputed and stored. */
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
  return { spent, budget: Number(row?.budget ?? 0) };
}

/** Run, judgment, role test-run and retro cost since local midnight in the project timezone (section 15). */
export async function spendToday(db: DbOrTx, projectId: string, timeZone: string): Promise<number> {
  const r = await db.execute<{ spent: string }>(sql`
    with midnight as (select (date_trunc('day', now() at time zone ${timeZone}) at time zone ${timeZone}) as t)
    select coalesce((select sum((r.usage->>'cost_usd')::numeric) from runs r join work_items w on w.id = r.work_item_id
                     where w.project_id = ${projectId} and r.created_at >= (select t from midnight)), 0)
         + coalesce((select sum(j.cost_usd) from judgments j where j.project_id = ${projectId} and j.created_at >= (select t from midnight)), 0)
         + coalesce((select sum((e.data->>'cost_usd')::numeric) from events e where e.project_id = ${projectId}
                     and e.type in ('role.test_run', 'role.retro') and e.created_at >= (select t from midnight)), 0) as spent`);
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

/**
 * The most one run may spend (docs/decisions/0030): the role's max_cost_usd (0 means no cap of its own), and never
 * more than what is left of the work item's budget and of the day's cap. The CLI stops after the turn that crosses
 * it, so a run ends close to the budget instead of a whole role cap past it.
 */
export async function runCostCap(
  db: DbOrTx,
  a: { roleCapUsd: number; workItemId: string; projectId: string; timeZone: string; dailyUsd: number },
): Promise<number> {
  const { spent, budget } = await refreshSpent(db, a.workItemId);
  const today = await spendToday(db, a.projectId, a.timeZone);
  const left = Math.min(budget - spent, a.dailyUsd - today);
  const cap = a.roleCapUsd > 0 ? Math.min(a.roleCapUsd, left) : left;
  return Math.max(0.01, Math.floor(cap * 100) / 100);
}
