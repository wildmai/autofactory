// Docs/decisions/0066: the change-size limit is gone. Work it escalated is decided again, once, at boot.
import { RETIRED_CHECKS } from '@factory/checks';
import { sql } from '@factory/db';
import type { AppContext } from './context';

/**
 * Escalated work items whose every escalated task stopped only on a retired check: the task's latest run succeeded,
 * the only required checks that failed in that attempt are retired ones, and the escalation does not wait for a
 * person for its own reason (a budget, a free round, a question for the author). Those items go back to work and
 * Act decides the tasks again on the runs they have; nothing reruns. Returns the work item ids released.
 */
export async function releaseRetiredEscalations(ctx: AppContext): Promise<string[]> {
  const retired = [...RETIRED_CHECKS];
  const rows = await ctx.db.execute<{ work_item_id: string; releasable: boolean }>(sql`
    select t.work_item_id,
      bool_and(
        coalesce(r.status = 'succeeded', false)
        and exists (
          select 1 from checks c
          where c.task_id = t.id and c.cycle = t.cycle and not c.ok
            and c.created_at >= coalesce(r.started_at, 'epoch'::timestamptz)
            and c.name in (${sql.join(
              retired.map((n) => sql`${n}`),
              sql`, `,
            )})
        )
        and not exists (
          select 1 from checks c
          where c.task_id = t.id and c.cycle = t.cycle and not c.ok
            and c.created_at >= coalesce(r.started_at, 'epoch'::timestamptz)
            and coalesce(c.detail->>'required', 'true') <> 'false'
            and c.name not in (${sql.join(
              retired.map((n) => sql`${n}`),
              sql`, `,
            )})
        )
        and coalesce(d.rule_id not in ('R1', 'R15', 'human_approve'), true)
        and coalesce(d.reason not like '%Questions:%', true)
      ) as releasable
    from tasks t
    join plans p on p.id = t.plan_id and p.active
    join work_items w on w.id = t.work_item_id and w.state = 'escalated'
    left join lateral (
      select status, started_at from runs where task_id = t.id order by created_at desc limit 1
    ) r on true
    left join lateral (
      select rule_id, reason from decisions where task_id = t.id order by created_at desc limit 1
    ) d on true
    where t.state = 'escalated'
    group by t.work_item_id`);
  const released: string[] = [];
  for (const row of rows.rows) {
    if (!row.releasable) continue;
    const moved = await ctx.engine.workItem(row.work_item_id, {
      type: 'escalation.obsolete',
      reason:
        'The change-size limit (diff_size) that stopped this work no longer exists; deciding again on the same runs.',
    });
    if (moved) released.push(row.work_item_id);
  }
  if (released.length)
    ctx.logger.info({ work_items: released }, 'released work escalated only by a retired check');
  return released;
}
