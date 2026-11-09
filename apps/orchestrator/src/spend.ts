import { type DbOrTx, eq, sql, workItems } from '@factory/db';

/** Docs/decisions/0064: a limit for comparisons; null (unlimited) never runs out. */
export const limitOf = (v: number | string | null | undefined): number =>
  v === null || v === undefined ? Number.POSITIVE_INFINITY : Number(v);

/** A limit for people: `$20.00`, or `unlimited`. */
export const limitText = (v: number | string | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(Number(v)) ? 'unlimited' : `$${Number(v).toFixed(2)}`;

/** The day's cap is reached (never when it is unlimited). */
export async function dailyCapReached(
  db: DbOrTx,
  projectId: string,
  config: { project: { timezone: string }; budgets: { daily_usd: number | null } },
): Promise<boolean> {
  if (config.budgets.daily_usd === null) return false;
  return (await spendToday(db, projectId, config.project.timezone)) >= config.budgets.daily_usd;
}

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

/** The work item's budget or the day's cap is used up (R1's test, for work that has no Act rules: planning). */
export async function overBudget(
  db: DbOrTx,
  workItemId: string,
  projectId: string,
  config: { project: { timezone: string }; budgets: { daily_usd: number | null } },
): Promise<boolean> {
  const { spent, budget } = await refreshSpent(db, workItemId);
  if (spent >= budget) return true;
  return dailyCapReached(db, projectId, config);
}

/**
 * Docs/decisions/0064: an agent's quota is what its role may spend on one task (`taskId`), or on one work item for a
 * role that does not run tasks (the supervisor, the checker). Counts that role's runs only.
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

/** The agent's quota on this task (or work item) is used up; never when the role's quota is unlimited. */
export async function quotaUsedUp(
  db: DbOrTx,
  a: { roleId: string; capUsd: number | null; workItemId: string; taskId: string | null },
): Promise<{ used: boolean; spent: number }> {
  if (a.capUsd === null) return { used: false, spent: 0 };
  const spent = await roleSpent(db, a);
  return { used: spent >= a.capUsd, spent };
}

/**
 * Docs/decisions/0063: what a work item (or one of its tasks) spent on runs and judgments after `since`. A round of
 * work that spent nothing cannot be ended by the budget, so the loops that have no other limit stop on it.
 */
export async function spentSince(
  db: DbOrTx,
  a: { workItemId: string; taskId?: string | null; since: Date },
): Promise<number> {
  const task = a.taskId ? sql`and task_id = ${a.taskId}` : sql``;
  const r = await db.execute<{ spent: string }>(sql`
    select coalesce((select sum((usage->>'cost_usd')::numeric) from runs
                     where work_item_id = ${a.workItemId} ${task} and created_at > ${a.since}), 0)
         + coalesce((select sum(cost_usd) from judgments
                     where work_item_id = ${a.workItemId} ${task} and created_at > ${a.since}), 0) as spent`);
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

/**
 * The most one run may spend (docs/decisions/0030, 0064): what is left of the agent's quota on this task (or work
 * item), of the work item's budget and of the day's cap, whichever is least. The CLI stops after the turn that crosses
 * it, so a run ends close to a limit instead of past it. Null when every limit is unlimited: the run gets no cap.
 */
export async function runCostCap(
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
): Promise<CostCap> {
  // Docs/decisions/0060: a run for the project as a whole (the liaison answering a question) has no work item: its
  // quota is the one run's, and the day's cap applies.
  const { spent, budget } = a.workItemId
    ? await refreshSpent(db, a.workItemId)
    : { spent: 0, budget: Number.POSITIVE_INFINITY };
  const today = await spendToday(db, a.projectId, a.timeZone);
  const quotaSpent =
    a.workItemId && a.roleCapUsd !== null
      ? await roleSpent(db, { roleId: a.roleId, workItemId: a.workItemId, taskId: a.taskId ?? null })
      : 0;
  const roleLeft = limitOf(a.roleCapUsd) - quotaSpent;
  const itemLeft = budget - spent;
  const dayLeft = limitOf(a.dailyUsd) - today;
  const cap = Math.min(roleLeft, itemLeft, dayLeft);
  const limitedBy: CostCap['limitedBy'] = !Number.isFinite(cap)
    ? 'none'
    : cap === roleLeft
      ? 'role'
      : cap === itemLeft
        ? 'work_item'
        : 'daily';
  const cents = (n: number) => Math.round(n * 100) / 100;
  const finite = (n: number) => (Number.isFinite(n) ? cents(n) : null);
  return {
    capUsd: Number.isFinite(cap) ? Math.max(0.01, Math.floor(cap * 100) / 100) : null,
    limitedBy,
    roleCapUsd: a.roleCapUsd,
    roleSpentUsd: cents(quotaSpent),
    workItemBudgetUsd: finite(budget),
    workItemSpentUsd: cents(spent),
    dailyCapUsd: a.dailyUsd,
    spentTodayUsd: cents(today),
  };
}

/** What a run may spend, and the numbers it came from, for the run's log line. Null limits are unlimited. */
export type CostCap = {
  /** The --max-budget-usd the run gets: never below $0.01, which the CLI needs to start; null for none. */
  capUsd: number | null;
  /** Which limit set it: the agent's quota left, the work item's budget left, the day's, or none (all unlimited). */
  limitedBy: 'role' | 'work_item' | 'daily' | 'none';
  roleCapUsd: number | null;
  roleSpentUsd: number;
  workItemBudgetUsd: number | null;
  workItemSpentUsd: number;
  dailyCapUsd: number | null;
  spentTodayUsd: number;
};

/** The cap and its sources as log fields (snake_case like the rest of the log). */
export function costCapFields(c: CostCap): Record<string, unknown> {
  return {
    max_budget_usd: c.capUsd,
    limited_by: c.limitedBy,
    role_cap_usd: c.roleCapUsd,
    role_spent_usd: c.roleSpentUsd,
    item_budget_usd: c.workItemBudgetUsd,
    item_spent_usd: c.workItemSpentUsd,
    daily_cap_usd: c.dailyCapUsd,
    spent_today_usd: c.spentTodayUsd,
  };
}
