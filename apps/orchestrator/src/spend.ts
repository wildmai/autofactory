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
