import { isRetiredCheck, isSkippedCheck } from '@factory/checks';
import type { Plan } from '@factory/contracts';
import {
  type TxContext,
  and,
  appendEvent,
  checks,
  desc,
  eq,
  inArray,
  newId,
  plans,
  runs,
  sql,
  tasks,
} from '@factory/db';
import type { EffectSink, TaskRow, WorkItemEffect, WorkItemRow } from '@factory/engine';
import { currentRoleVersion, parseRoleSpec } from '@factory/registry';
import { type TriageSummary, marker, renderDone, renderEscalation, renderPickedUp } from '@factory/trackers';
import type { Provider } from '@factory/trackers';
import { integrationBranch } from '@factory/workspace';
import { askForApproval, cancelApprovals } from './approvals';
import { factoryInstance } from './claims';
import { type AppContext, configOf, loadProject } from './context';
import type { QueueName } from './jobs/queue';
import { enqueueOutbox, linkRef, linkText } from './outbox';
import { TrackerSync } from './sync';
import { announceTimer, cancelTimers } from './timers';

// Docs/decisions/0080: a held task is open work too: stop and replan end it.
const ACTIVE_TASK = [
  'pending',
  'ready',
  'running',
  'checking',
  'deciding',
  'rework',
  'escalated',
  'held',
  'waiting',
] as const;
const TERMINAL_ITEM = ['done', 'rejected', 'cancelled', 'failed'];

/** The factory's EffectSink: semantic effects → pg-boss jobs, outbox rows and ledger events, in the caller's transaction. */
export class FactorySink implements EffectSink {
  private readonly sync: TrackerSync;
  constructor(private readonly ctx: AppContext) {
    this.sync = new TrackerSync(ctx);
  }

  private send(
    tx: TxContext,
    queue: QueueName,
    data: object,
    singletonKey: string,
    projectId?: string,
  ): Promise<void> {
    return this.ctx.queue.send(queue, data, { singletonKey, tx, projectId });
  }

  private async comment(
    tx: TxContext,
    item: WorkItemRow,
    key: string,
    body: string,
    link?: { entityType: string; entityId: string },
  ): Promise<void> {
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: { op: 'comment.upsert', issue: item.externalId, body },
      idempotencyKey: `${item.id}:comment:${key}`,
      ...(link ? { link } : {}),
    });
  }

  private async attention(
    tx: TxContext,
    item: WorkItemRow,
    open: boolean,
    reason: string | null,
  ): Promise<void> {
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'attention.changed',
      data: { open, reason, state: item.state },
    });
    // The job reads the project's notification settings; only states someone asked to hear about qualify.
    if (open && (item.state === 'escalated' || item.state === 'awaiting_approval'))
      await this.send(
        tx,
        'notify',
        { workItemId: item.id, state: item.state, reason },
        `notify:${item.id}:${item.state}:${item.updatedAt.getTime()}`,
      );
  }

  async workItem(
    tx: TxContext,
    a: { item: WorkItemRow; from: string; event?: { type: string }; effects: WorkItemEffect[] },
  ): Promise<void> {
    const { item } = a;
    const stamp = item.updatedAt.getTime();
    // Section 9: `/factory approve` merges the pull request when the project sets merge_on_approve (0124).
    if (item.state === 'done' && a.event?.type === 'command.approve') await this.mergeOnApprove(tx, item);
    await this.send(tx, 'memory', { workItemId: item.id }, `memory:item:${item.id}:${stamp}:${item.state}`);
    for (const e of a.effects) {
      switch (e.type) {
        case 'judge':
          await this.send(
            tx,
            'judge',
            { workItemId: item.id, checkpoint: e.checkpoint },
            `judge:${item.id}:${e.checkpoint}:${stamp}`,
          );
          break;
        case 'supervisor':
          await this.send(
            tx,
            'supervisor',
            { workItemId: item.id, mode: e.mode, note: e.note ?? null, attempt: 1 },
            `supervisor:${item.id}:${e.mode}:${stamp}`,
          );
          break;
        case 'analyst.clarify':
          await this.send(
            tx,
            'analyst',
            { workItemId: item.id },
            `analyst:${item.id}:${stamp}`,
            item.projectId,
          );
          break;
        case 'comment':
          await this.renderComment(tx, item, e.template, e.reason ?? null, stamp, a.event?.type);
          break;
        case 'attention':
          await this.attention(tx, item, true, e.reason);
          break;
        case 'attention.clear':
          await this.attention(tx, item, false, null);
          break;
        case 'plan.apply':
          await this.applyPlan(tx, item);
          break;
        case 'integrate':
          await this.send(
            tx,
            'integrate',
            { workItemId: item.id },
            `integrate:${item.id}:${stamp}`,
            item.projectId,
          );
          break;
        case 'checker.run':
          await this.send(
            tx,
            'checker',
            { workItemId: item.id },
            `checker:${item.id}:${stamp}`,
            item.projectId,
          );
          break;
        case 'subissues.close':
          await this.sync.closeAll(tx, item);
          break;
        case 'runs.pause':
          await this.send(
            tx,
            'kill',
            { workItemId: item.id, before: item.updatedAt.toISOString() },
            `kill:${item.id}:${stamp}`,
          );
          break;
        case 'runs.kill': {
          await this.send(
            tx,
            'kill',
            { workItemId: item.id, before: item.updatedAt.toISOString() },
            `kill:${item.id}:${stamp}`,
          );
          const open = await tx.db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workItemId, item.id), inArray(tasks.state, [...ACTIVE_TASK])));
          for (const t of open) await this.ctx.engine.task(t.id, { type: 'cancel' }, { tx });
          break;
        }
        case 'tasks.retry_escalated': {
          const esc = await tx.db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'escalated')));
          for (const t of esc) await this.ctx.engine.task(t.id, { type: 'command.retry' }, { tx });
          break;
        }
        case 'tasks.approve_escalated': {
          const esc = await tx.db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'escalated')));
          for (const t of esc) await this.ctx.engine.task(t.id, { type: 'command.approve' }, { tx });
          break;
        }
        case 'tasks.redecide_escalated':
        case 'tasks.recover_cost': {
          const esc = await tx.db
            .select({ id: tasks.id, cycle: tasks.cycle })
            .from(tasks)
            .where(
              and(
                eq(tasks.workItemId, item.id),
                eq(tasks.state, 'escalated'),
                e.type === 'tasks.recover_cost'
                  ? inArray(
                      tasks.planId,
                      tx.db.select({ id: plans.id }).from(plans).where(eq(plans.active, true)),
                    )
                  : undefined,
              ),
            );
          for (const t of esc) {
            const [latest] =
              e.type === 'tasks.recover_cost'
                ? await tx.db
                    .select({ cycle: runs.cycle })
                    .from(runs)
                    .where(eq(runs.taskId, t.id))
                    .orderBy(desc(runs.createdAt), desc(runs.id))
                    .limit(1)
                : [{ cycle: t.cycle }];
            await this.ctx.engine.task(
              t.id,
              latest?.cycle === t.cycle
                ? { type: 'escalation.obsolete', reason: e.reason }
                : { type: 'command.retry' },
              { tx },
            );
          }
          break;
        }
        case 'schedule':
          await this.send(tx, 'tick', {}, 'tick');
          break;
        case 'status.sync':
          await this.syncStatus(tx, item);
          break;
      }
    }
    // Settled without an explicit close (stop, reject): the remaining sub-issues close as not planned.
    if (TERMINAL_ITEM.includes(item.state) && !a.effects.some((e) => e.type === 'subissues.close'))
      await this.sync.closeAll(tx, item);
    // Docs/decisions/0069: settled, it cleans up after itself (a done item: its PR, worktrees and branches too).
    if (TERMINAL_ITEM.includes(item.state) && !TERMINAL_ITEM.includes(a.from))
      await this.send(tx, 'tidy', { workItemId: item.id }, `tidy:${item.id}:${stamp}`, item.projectId);
    // A scheduled job's issue closes when its run settles (7.4).
    if (TERMINAL_ITEM.includes(item.state) && item.kind === 'scheduled')
      await enqueueOutbox(tx.db, {
        projectId: item.projectId,
        provider: item.provider as Provider,
        op: {
          op: 'issue.close',
          issue: item.externalId,
          reason: item.state === 'done' ? 'completed' : 'not_planned',
        },
        idempotencyKey: `${item.id}:close`,
      });
  }

  async task(
    tx: TxContext,
    a: { task: TaskRow; item: WorkItemRow; effects: Array<{ type: string } & Record<string, unknown>> },
  ): Promise<void> {
    const { task, item } = a;
    await this.send(
      tx,
      'memory',
      { workItemId: item.id },
      `memory:task:${task.id}:${task.updatedAt.getTime()}:${task.state}`,
    );
    const [{ n }] = (
      await tx.db.execute<{ n: number }>(sql`select count(*)::int as n from runs where task_id = ${task.id}`)
    ).rows as [{ n: number }];
    for (const e of a.effects) {
      switch (e.type) {
        case 'harness.run':
          await this.send(
            tx,
            'harness',
            { taskId: task.id, cycle: task.cycle },
            `harness:${task.id}:${task.cycle}:${n + 1}`,
          );
          break;
        case 'checks.run':
          await this.send(
            tx,
            'checks',
            { taskId: task.id, cycle: task.cycle },
            `checks:${task.id}:${task.cycle}:${n}`,
            item.projectId,
          );
          break;
        case 'act.decide':
          await this.send(
            tx,
            'act',
            { taskId: task.id, cycle: task.cycle },
            `act:${task.id}:${task.cycle}:${n}`,
            item.projectId,
          );
          break;
        case 'comment.escalation': {
          const reason = String(e.reason);
          const failed = await tx.db
            .select({ name: checks.name, summary: checks.summary, detail: checks.detail })
            .from(checks)
            .where(and(eq(checks.taskId, task.id), eq(checks.cycle, task.cycle), eq(checks.ok, false)))
            .then((rows) => rows.filter((c) => !isRetiredCheck(c.name) && !isSkippedCheck(c)));
          await this.comment(
            tx,
            item,
            `escalation:${task.key}:${task.cycle}:${n}`,
            renderEscalation({
              externalKey: item.externalKey,
              reason,
              questions: [],
              stepId: `${task.key}-${task.cycle}`,
              failedChecks: failed.map((c) => ({
                name: c.name,
                summary: c.summary,
                tail: (c.detail as { tail?: string } | null)?.tail ?? null,
              })),
            }),
          );
          break;
        }
        case 'run.kill':
          await this.send(
            tx,
            'kill',
            { taskId: task.id, before: task.updatedAt.toISOString() },
            `kill-task:${task.id}:${task.updatedAt.getTime()}`,
          );
          break;
        case 'schedule':
          await this.send(tx, 'tick', {}, 'tick');
          break;
        case 'comment.phase':
          await this.sync.phaseComment(tx, item, task, e.phase as 'do' | 'check' | 'act');
          break;
        case 'subissue.close':
          await this.sync.taskSettled(tx, item, task);
          break;
        case 'subissue.reopen':
          await this.sync.reopenTaskIssue(tx, item, task);
          break;
        case 'approval.ask':
          await askForApproval(tx, item, task);
          break;
        case 'approval.cancel':
          await cancelApprovals(tx, task);
          break;
        case 'timer.set': {
          const { config } = await loadProject(tx.db, item.projectId);
          await announceTimer(tx, item, task, config.project.timezone);
          break;
        }
        case 'timer.cancel':
          await cancelTimers(tx, task);
          break;
      }
    }
    // Failed, cancelled or superseded tasks close their sub-issue too (idempotent with subissue.close).
    if (!a.effects.some((e) => e.type === 'subissue.close')) await this.sync.taskSettled(tx, item, task);
  }

  private async renderComment(
    tx: TxContext,
    item: WorkItemRow,
    template: string,
    reason: string | null,
    stamp: number,
    cause?: string,
  ): Promise<void> {
    switch (template) {
      case 'done':
        return this.comment(
          tx,
          item,
          `done:${stamp}`,
          `${marker('status', { item: item.externalKey, step: 'done' })}\n**Factory** ${await this.doneText(tx, item, cause)}`,
        );
      case 'picked_up':
        return this.comment(
          tx,
          item,
          'picked_up',
          renderPickedUp({ externalKey: item.externalKey, claim: await factoryInstance(this.ctx) }),
          { entityType: 'status_comment', entityId: item.id },
        );
      case 'triaged':
        // Same link as picked_up, so the outbox edits that comment in place (scenario 3).
        return this.comment(
          tx,
          item,
          `triaged:${stamp}`,
          renderPickedUp({
            externalKey: item.externalKey,
            triage: item.triage as TriageSummary | null,
            state: item.state,
            claim: await factoryInstance(this.ctx),
          }),
          { entityType: 'status_comment', entityId: item.id },
        );
      case 'approval': {
        // Only reference the PR when one was queued; otherwise the pushed branch is the deliverable.
        const pr = await tx.db.execute<{ n: number }>(sql`
          select count(*)::int as n from outbox where op = 'pr.upsert'
            and payload->'link'->>'entityType' = 'pr' and payload->'link'->>'entityId' = ${item.id}`);
        const hasPr = (pr.rows[0]?.n ?? 0) > 0;
        const summary = await this.acceptanceSummary(tx, item);
        const merging = await tx.db.execute<{ n: number }>(sql`
          select count(*)::int as n from outbox where op = 'pr.merge'
            and payload->'link'->>'entityType' = 'work_item' and payload->'link'->>'entityId' = ${item.id}`);
        return this.comment(
          tx,
          item,
          `approval:${stamp}`,
          renderDone({
            externalKey: item.externalKey,
            prUrl: hasPr ? linkText('pr', item.id) : null,
            autoMerge: (merging.rows[0]?.n ?? 0) > 0,
            summary: hasPr
              ? summary
              : `${summary} The work is on branch \`${integrationBranch(item.externalKey)}\`.`,
          }),
        );
      }
      case 'escalation':
        return this.comment(
          tx,
          item,
          `escalation:${stamp}`,
          renderEscalation({
            externalKey: item.externalKey,
            reason: reason ?? 'needs a decision',
            questions: [],
            stepId: String(stamp),
          }),
        );
      default: {
        const text: Record<string, string> = {
          rejected: `will not work on this: ${reason ?? 'out of scope'}.`,
          // Docs/decisions/0045: the evidence goes to the person, who can overrule it (docs/decisions/0036).
          no_change: `found nothing to change: ${reason ?? 'the code already does this'}\n\nIf it still happens, reply with \`/factory replan <what you see>\` and the factory plans it.`,
          pr_closed:
            'saw the pull request closed without merging, so this item is rejected. Reply with `/factory replan <what to change>` to plan it again.',
          ask_type: `is not sure what kind of work this is (${reason ?? 'low confidence'}). Reply with \`/factory type <feature|bug|refactor|docs|ops|idea|question>\`.`,
          paused: 'paused this item. Resume with `/factory resume`.',
          resumed: 'resumed this item.',
          cancelled: 'stopped work on this item.',
          check: `checked the merged work. ${reason ?? ''}`,
        };
        return this.comment(
          tx,
          item,
          `${template}:${stamp}`,
          `${marker('status', { item: item.externalKey, step: template })}\n**Factory** ${text[template] ?? template}`,
        );
      }
    }
  }

  /** The outbox rows of one op linked to this item's PR or to the item itself. */
  private async queued(tx: TxContext, item: WorkItemRow, op: string, entityType: 'pr' | 'work_item') {
    const r = await tx.db.execute<{ n: number }>(sql`
      select count(*)::int as n from outbox where op = ${op}
        and payload->'link'->>'entityType' = ${entityType} and payload->'link'->>'entityId' = ${item.id}`);
    return (r.rows[0]?.n ?? 0) > 0;
  }

  /** Docs/decisions/0124: an approved item's pull request is merged by the factory only with merge_on_approve. */
  private async mergeOnApprove(tx: TxContext, item: WorkItemRow): Promise<void> {
    const { config } = await loadProject(tx.db, item.projectId);
    if (!config.policies.merge_on_approve) return;
    if (!(await this.queued(tx, item, 'pr.upsert', 'pr'))) return;
    if (await this.queued(tx, item, 'pr.merge', 'work_item')) return;
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: 'github',
      op: {
        op: 'pr.merge',
        pr: linkRef('pr', item.id, 'external_number'),
        title: `${item.externalKey}: ${item.title}`,
      },
      idempotencyKey: `${item.id}:pr:merge:approve`,
      link: { entityType: 'work_item', entityId: item.id },
    });
  }

  /**
   * Docs/decisions/0124: what done means for the pull request. Section 6 moves an approved item to done before
   * anything is merged; the comment says so, instead of reading as if the work had landed.
   */
  private async doneText(tx: TxContext, item: WorkItemRow, cause: string | undefined): Promise<string> {
    if (cause === 'pr.merged') return 'is done with this item: the pull request was merged. Thanks!';
    if (!(await this.queued(tx, item, 'pr.upsert', 'pr')))
      return `is done with this item. The work is on branch \`${integrationBranch(item.externalKey)}\`.`;
    if (await this.queued(tx, item, 'pr.merge', 'work_item'))
      return 'is done with this item; the factory is merging the pull request. If GitHub refuses the merge, merge it yourself.';
    return 'is done with this item. The pull request is approved but still open: a person merges it (`policies.merge_on_approve` is off).';
  }

  /** How the active plan's tasks were accepted, from the ledger (docs/decisions/0021), not assumed. */
  private async acceptanceSummary(tx: TxContext, item: WorkItemRow): Promise<string> {
    const res = await tx.db.execute<{ key: string; state: string; human: boolean }>(sql`
      select t.key, t.state, exists (
        select 1 from decisions d join tasks o on o.id = d.task_id
        where o.work_item_id = t.work_item_id and o.key = t.key and d.action = 'accept' and d.decided_by = 'human'
      ) as human
      from tasks t join plans p on p.id = t.plan_id and p.active
      where t.work_item_id = ${item.id}
      order by t.created_at, t.key`);
    const rows = res.rows;
    const code = (keys: string[]) => keys.map((k) => `\`${k}\``).join(', ');
    const human = rows.filter((r) => r.state === 'accepted' && r.human).map((r) => r.key);
    const open = rows.filter((r) => r.state !== 'accepted').map((r) => r.key);
    const reviewed = rows.length - human.length - open.length;
    const parts = [
      human.length || open.length
        ? `${reviewed} of ${rows.length} tasks passed their checks and acceptance review.`
        : 'Every task passed its checks and acceptance review.',
    ];
    if (human.length) parts.push(`A person accepted ${code(human)} with \`/factory approve\`.`);
    if (open.length) parts.push(`Not accepted: ${code(open)}.`);
    return parts.join(' ');
  }

  private async syncStatus(tx: TxContext, item: WorkItemRow): Promise<void> {
    const { config } = await loadProject(tx.db, item.projectId);
    if (!config.sync.mirror_status) return;
    const provider = item.provider as Provider;
    const labels = [
      item.kind ? `factory:kind/${item.kind}` : null,
      item.state === 'escalated' ? 'factory:blocked' : null,
    ].filter((l): l is string => l !== null);
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider,
      op: { op: 'issue.labels.set', issue: item.externalId, labels },
      idempotencyKey: `${item.id}:labels:${item.state}:${item.updatedAt.getTime()}`,
    });
    const status =
      config.status_mapping[provider]?.[item.state as keyof (typeof config.status_mapping)['github']];
    if (status) {
      await enqueueOutbox(tx.db, {
        projectId: item.projectId,
        provider,
        op: { op: 'issue.status.set', issue: item.externalId, status },
        idempotencyKey: `${item.id}:status:${item.state}:${item.updatedAt.getTime()}`,
      });
    }
  }

  /**
   * plan.valid: activate the newest plan version, supersede unfinished tasks of older plans, create the
   * new tasks pinned to each role's current published version, and promote the ones with no dependencies.
   */
  private async applyPlan(tx: TxContext, item: WorkItemRow): Promise<void> {
    const [plan] = await tx.db
      .select()
      .from(plans)
      .where(eq(plans.workItemId, item.id))
      .orderBy(desc(plans.version))
      .limit(1);
    if (!plan) throw new Error(`plan.apply: no plan for ${item.id}`);
    const old = await tx.db
      .select({ id: plans.id })
      .from(plans)
      .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
    const superseded: string[] = [];
    for (const o of old.filter((p) => p.id !== plan.id)) {
      const unfinished = await tx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.planId, o.id), inArray(tasks.state, [...ACTIVE_TASK])));
      for (const t of unfinished) {
        await this.ctx.engine.task(t.id, { type: 'supersede' }, { tx });
        superseded.push(t.id);
      }
    }
    await tx.db
      .update(plans)
      .set({ active: false })
      .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
    await tx.db.update(plans).set({ active: true }).where(eq(plans.id, plan.id));

    const { project } = await loadProject(tx.db, item.projectId);
    const config = configOf(project);
    const body = plan.body as Plan;
    // Accepted work survives a replan (docs/decisions/0012): a task the new plan lists with the same key and role
    // as an accepted one moves into the new plan as it is, instead of running again.
    const accepted = new Map(
      (
        await tx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'accepted')))
      ).map((t) => [t.key, t]),
    );
    const carried: string[] = [];
    // Rows created in one transaction share now(); spread created_at by 1 ms so lists keep plan order.
    const base = Date.now();
    for (const [index, t] of body.tasks.entries()) {
      const kept = accepted.get(t.key);
      if (kept && kept.roleId === t.role && kept.planId !== plan.id) {
        await tx.db
          .update(tasks)
          .set({ planId: plan.id, updatedAt: new Date() })
          .where(eq(tasks.id, kept.id));
        carried.push(t.key);
        continue;
      }
      const role = await currentRoleVersion(tx.db, t.role);
      if (!role) throw new Error(`plan.apply: role ${t.role} has no published version`);
      const spec = parseRoleSpec(role.spec);
      const harness = t.harness ?? pickHarness(spec, (h) => this.ctx.harnessAvailable(h, config));
      await tx.db.insert(tasks).values({
        id: newId(),
        workItemId: item.id,
        planId: plan.id,
        key: t.key,
        title: t.title,
        roleId: t.role,
        roleVersion: role.version,
        harness,
        dependsOn: t.depends_on,
        acceptance: t.acceptance,
        allowedPaths: t.allowed_paths,
        createdAt: new Date(base + index),
      });
    }
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'plan.applied',
      data: { plan_id: plan.id, version: plan.version, tasks: body.tasks.length, carried },
    });
    await this.ctx.engine.promoteReady(plan.id, tx);
    await this.sync.planApplied(tx, item, superseded);
    await this.ctx.engine.settle(item.id, plan.id, tx);
  }
}

/**
 * Harness for a task the plan left at null: the role's own harness (docs/decisions/0042). When it is not
 * available, the other one is used, so a host without Codex still finishes a plan that names a Codex role.
 */
export function pickHarness(
  spec: { harness: 'claude_code' | 'codex' },
  available: (h: 'claude_code' | 'codex') => boolean,
): 'claude_code' | 'codex' {
  const other = spec.harness === 'codex' ? 'claude_code' : 'codex';
  if (available(spec.harness)) return spec.harness;
  return available(other) ? other : spec.harness;
}

/** Latest run of a task, for job handlers. */
export async function latestRun(tx: Pick<TxContext, 'db'>, taskId: string) {
  const [r] = await tx.db
    .select()
    .from(runs)
    .where(eq(runs.taskId, taskId))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return r ?? null;
}
