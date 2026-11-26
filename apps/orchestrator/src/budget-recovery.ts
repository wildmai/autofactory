// ADR 0108: release only proven legacy cost blockers, atomically with their next jobs.
import { events, and, appendEvent, desc, eq, plans, sql, tasks, withTx, workItems } from '@factory/db';
import type { AppContext } from './context';

/** A recorded internal cost stop, never a provider refusal, invalid report or human decision. */
export function retiredCostDecision(d: {
  rule: string | null;
  reason: string;
  decidedBy: string;
  status: string | null;
  error: string | null;
  argv: string[] | null;
  denied?: boolean;
}): boolean {
  if (d.decidedBy !== 'rule' || d.status === 'invalid_output' || d.denied) return false;
  if (
    d.status &&
    d.status !== 'succeeded' &&
    ![
      'budget_exceeded',
      'role_budget_exceeded',
      'run_budget_exceeded',
      'orchestrator_restart',
      'run_lost',
    ].includes(d.error ?? '')
  )
    return false;
  switch (d.rule) {
    case 'R1':
      return d.reason.startsWith('Budget:');
    case 'R15':
      return d.reason.startsWith('The last round of this task spent nothing, so the budget');
    case 'R2I':
      return d.reason.startsWith('The last attempt was interrupted and its usage was not recorded.');
    case 'R2B':
      return d.error === 'run_budget_exceeded' && !!d.argv?.includes('--max-budget-usd');
    case 'C4':
      return (
        d.reason === 'The budget is used up before the checker could run.' ||
        /^The checker has spent \$[\d.]+ of its \$[\d.]+ for this issue\./.test(d.reason) ||
        d.reason.startsWith('The last round of checks spent nothing, so the budget')
      );
    default:
      return false;
  }
}

export async function releaseBudgetEscalations(ctx: AppContext): Promise<string[]> {
  const candidates = await ctx.db
    .select({ id: workItems.id })
    .from(workItems)
    .where(eq(workItems.state, 'escalated'));
  const released: string[] = [];
  for (const candidate of candidates) {
    const moved = await withTx(ctx.database.pool, async (tx) => {
      const [item] = await tx.db.select().from(workItems).where(eq(workItems.id, candidate.id)).for('update');
      if (item?.state !== 'escalated') return false;
      const [source] = await tx.db
        .select()
        .from(events)
        .where(and(eq(events.workItemId, item.id), eq(events.type, 'work_item.state')))
        .orderBy(desc(events.id))
        .limit(1);
      const data = source?.data as { from?: string; to?: string; event?: string } | undefined;
      if (data?.to !== 'escalated') return false;
      const requireReview = async (reason: string) => {
        const previous = await tx.db.execute(sql`select 1 from events where work_item_id=${item.id}
          and type='budget.recovery_required' and data->>'sourceEventId'=${source!.id} limit 1`);
        if (previous.rows.length) return;
        const guidance = `Cost limits are retired. ${reason} Inspect the saved evidence and choose /factory retry after resolving the blocker, or /factory replan <note>. No increase to a cost reference is needed.`;
        await appendEvent(tx.db, {
          projectId: item.projectId,
          workItemId: item.id,
          type: 'budget.recovery_required',
          data: { sourceEventId: source!.id, reason: guidance },
        });
        await appendEvent(tx.db, {
          projectId: item.projectId,
          workItemId: item.id,
          type: 'attention.changed',
          data: { open: true, state: 'escalated', reason: guidance },
        });
      };
      // A held call and permissions need their original decision; no migration grants it.
      const blocked = await tx.db.execute<{ n: number }>(sql`
        select count(*)::int as n from tool_approvals where work_item_id=${item.id} and status='pending'`);
      if (blocked.rows[0]!.n) return false;
      const activeTasks = await tx.db
        .select({ id: tasks.id, state: tasks.state })
        .from(tasks)
        .innerJoin(plans, and(eq(plans.id, tasks.planId), eq(plans.active, true)))
        .where(eq(tasks.workItemId, item.id));
      if (activeTasks.some((t) => ['held', 'running', 'checking', 'deciding'].includes(t.state)))
        return false;
      const escalated = activeTasks.filter((t) => t.state === 'escalated');
      const phase = data.from;
      if (!['planning', 'replanning', 'in_progress', 'accepting'].includes(phase ?? '')) {
        if (data.event === 'budget.exceeded')
          await requireReview('The original execution phase is not recorded.');
        return false;
      }
      if (data.event === 'budget.exceeded') {
        if (!['planning', 'replanning'].includes(phase!) || escalated.length) return false;
      } else if (data.event === 'task.escalated' && phase === 'in_progress' && escalated.length) {
        for (const task of escalated) {
          const result = await tx.db.execute<Parameters<typeof retiredCostDecision>[0]>(sql`
            select d.rule_id as rule, d.reason, d.decided_by as "decidedBy", r.status, r.error, r.argv,
              exists (select 1 from events e where e.run_id=r.id and e.type='run.finished'
                and (jsonb_path_exists(e.data, '$.permission_denials[*]') or jsonb_path_exists(e.data, '$.refusals[*]'))) as denied
            from decisions d left join lateral (
              select id, status, error, argv from runs where task_id=${task.id} order by created_at desc, id desc limit 1
            ) r on true where d.task_id=${task.id} order by d.created_at desc, d.id desc limit 1`);
          const evidence = result.rows[0];
          if (!evidence || !retiredCostDecision(evidence)) {
            if (evidence?.decidedBy === 'rule' && ['R1', 'R15', 'R2I', 'R2B'].includes(evidence.rule ?? ''))
              await requireReview(
                'The saved cost escalation also contains an invalid report, denied operation, or another failure without sufficient recovery evidence.',
              );
            return false;
          }
        }
      } else if (data.event === 'integration.failed' && phase === 'accepting' && !escalated.length) {
        const result = await tx.db.execute<Parameters<typeof retiredCostDecision>[0]>(sql`
          select d.rule_id as rule, d.reason, d.decided_by as "decidedBy", r.status, r.error, r.argv,
              exists (select 1 from events e where e.run_id=r.id and e.type='run.finished'
                and (jsonb_path_exists(e.data, '$.permission_denials[*]') or jsonb_path_exists(e.data, '$.refusals[*]'))) as denied
          from decisions d left join runs r on r.id=d.run_id
          where d.work_item_id=${item.id} and d.task_id is null order by d.created_at desc, d.id desc limit 1`);
        if (!result.rows[0] || !retiredCostDecision(result.rows[0])) return false;
      } else return false;
      const reason =
        'Legacy cost controls were retired; resume the recorded phase with current checks and permissions.';
      const transition = await ctx.engine.workItem(
        item.id,
        {
          type: 'budget.obsolete',
          phase: phase as 'planning' | 'replanning' | 'in_progress' | 'accepting',
          reason,
        },
        { tx, data: { sourceEventId: source!.id, policy: 'observe_only' } },
      );
      if (!transition) return false;
      await appendEvent(tx.db, {
        projectId: item.projectId,
        workItemId: item.id,
        type: 'budget.recovered',
        data: { sourceEventId: source!.id, phase, policy: 'observe_only' },
      });
      return true;
    });
    if (moved) released.push(candidate.id);
  }
  if (released.length) ctx.logger.info({ work_items: released }, 'recovered verified legacy cost blockers');
  return released;
}
