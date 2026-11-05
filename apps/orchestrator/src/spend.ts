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

/**
 * The most one run may spend (docs/decisions/0030): the role's max_cost_usd (0 means no cap of its own), and never
 * more than what is left of the work item's budget and of the day's cap. The CLI stops after the turn that crosses
 * it, so a run ends close to the budget instead of a whole role cap past it.
 */
export async function runCostCap(
  db: DbOrTx,
  a: { roleCapUsd: number; workItemId: string | null; projectId: string; timeZone: string; dailyUsd: number },
): Promise<CostCap> {
  // Docs/decisions/0060: a run for the project as a whole (the liaison answering a question) has only the day's cap.
  const { spent, budget } = a.workItemId
    ? await refreshSpent(db, a.workItemId)
    : { spent: 0, budget: Number.POSITIVE_INFINITY };
  const today = await spendToday(db, a.projectId, a.timeZone);
  const itemLeft = budget - spent;
  const dayLeft = a.dailyUsd - today;
  const limitedBy: CostCap['limitedBy'] =
    a.roleCapUsd > 0 && a.roleCapUsd <= Math.min(itemLeft, dayLeft)
      ? 'role'
      : itemLeft <= dayLeft
        ? 'work_item'
        : 'daily';
  const cap = Math.min(a.roleCapUsd > 0 ? a.roleCapUsd : Number.POSITIVE_INFINITY, itemLeft, dayLeft);
  const cents = (n: number) => Math.round(n * 100) / 100;
  return {
    capUsd: Math.max(0.01, Math.floor(cap * 100) / 100),
    limitedBy,
    roleCapUsd: a.roleCapUsd,
    workItemBudgetUsd: cents(budget),
    workItemSpentUsd: cents(spent),
    dailyCapUsd: a.dailyUsd,
    spentTodayUsd: cents(today),
  };
}

/** What a run may spend, and the numbers it came from, for the run's log line. */
export type CostCap = {
  /** The --max-budget-usd the run gets: never below $0.01, which the CLI needs to start. */
  capUsd: number;
  /** Which limit set it: the role's max_cost_usd, the work item's budget left, or the day's. */
  limitedBy: 'role' | 'work_item' | 'daily';
  roleCapUsd: number;
  workItemBudgetUsd: number;
  workItemSpentUsd: number;
  dailyCapUsd: number;
  spentTodayUsd: number;
};

/** The cap and its sources as log fields (snake_case like the rest of the log). */
export function costCapFields(c: CostCap): Record<string, unknown> {
  return {
    max_budget_usd: c.capUsd,
    limited_by: c.limitedBy,
    role_cap_usd: c.roleCapUsd,
    item_budget_usd: c.workItemBudgetUsd,
    item_spent_usd: c.workItemSpentUsd,
    daily_cap_usd: c.dailyCapUsd,
    spent_today_usd: c.spentTodayUsd,
  };
}
