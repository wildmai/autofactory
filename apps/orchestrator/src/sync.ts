// Section 7.4: the tracker as the project-management view. Every write is an outbox row in the caller's
// transaction; entities that are edited in place (plan comment, phase comments, milestone, sub-issues) carry a
// tracker_links link so retries and later versions edit instead of duplicating.
import { isRetiredCheck, isSkippedCheck } from '@factory/checks';
import type { Plan } from '@factory/contracts';
import {
  type TxContext,
  and,
  asc,
  checks,
  decisions,
  desc,
  eq,
  outbox,
  plans,
  sql,
  stableUuid,
  tasks,
} from '@factory/db';
import { type TaskRow, type WorkItemRow, dueDate } from '@factory/engine';
import type { FactoryConfig } from '@factory/registry';
import {
  type OutboxOp,
  type Phase,
  type Provider,
  type Ref,
  renderPhaseComment,
  renderPlanComment,
  renderTaskIssueBody,
} from '@factory/trackers';
import { type AppContext, loadProject } from './context';
import { enqueueOutbox, hash, linkRef, linkText } from './outbox';

const TERMINAL_TASK = ['accepted', 'failed', 'superseded', 'cancelled'];

/** How a task's sub-issue is written in text: `#12` on GitHub, the identifier on Linear. */
const taskRefText = (provider: Provider, taskId: string) =>
  provider === 'github'
    ? `#${linkText('task', taskId, 'external_number')}`
    : linkText('task', taskId, 'external_number');

export const taskLabels = (t: Pick<TaskRow, 'roleId' | 'harness' | 'cycle'>) => [
  'factory:task',
  `factory:role/${t.roleId}`,
  `factory:harness/${t.harness}`,
  `factory:cycle/${t.cycle}`,
];

/** True when a sub-issue was (or will be) created for the task, so ops may reference its link. */
export async function hasTaskIssue(tx: Pick<TxContext, 'db'>, taskId: string): Promise<boolean> {
  return (await taskIssues(tx, [taskId])).has(taskId);
}

export async function taskIssues(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const list = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  const links = await tx.db.execute<{ id: string }>(
    sql`select entity_id as id from tracker_links where entity_type='task' and entity_id in (${list})`,
  );
  const found = new Set(links.rows.map((l) => l.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    const pending = await tx.db.execute<{ id: string }>(sql`
      select payload->'link'->>'entityId' as id from outbox
      where op='issue.create' and payload->'link'->>'entityType'='task' and status not in ('dead','skipped')
        and payload->'link'->>'entityId' in (${sql.join(
          missing.map((id) => sql`${id}`),
          sql`, `,
        )})`);
    for (const row of pending.rows) found.add(row.id);
  }
  return found;
}

export class TrackerSync {
  constructor(private readonly ctx: AppContext) {}

  private async put(
    tx: TxContext,
    item: WorkItemRow,
    op: OutboxOp,
    key: string,
    link?: { entityType: string; entityId: string },
  ): Promise<void> {
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op,
      idempotencyKey: `${item.id}:${key}`,
      ...(link ? { link } : {}),
    });
  }

  private async config(tx: TxContext, item: WorkItemRow): Promise<FactoryConfig> {
    return (await loadProject(tx.db, item.projectId)).config;
  }

  /**
   * plan.valid: sub-issues for the new tasks (in dependency order, so blocked-by text resolves), the plan
   * comment, and the milestone with the due date. Superseded tasks' sub-issues close as not planned.
   */
  async planApplied(tx: TxContext, item: WorkItemRow, superseded: string[]): Promise<void> {
    const config = await this.config(tx, item);
    const provider = item.provider as Provider;
    const [plan] = await tx.db
      .select()
      .from(plans)
      .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
    if (!plan) return;
    const rows = await tx.db
      .select()
      .from(tasks)
      .where(eq(tasks.planId, plan.id))
      .orderBy(asc(tasks.createdAt));
    const byKey = new Map(rows.map((t) => [t.key, t]));

    if (config.sync.subissues_for_tasks) {
      for (const t of rows) {
        const blockers = t.dependsOn.map((k) => byKey.get(k)).filter((x): x is TaskRow => !!x);
        await this.put(
          tx,
          item,
          {
            op: 'issue.create',
            title: `${t.key}: ${t.title}`,
            body: renderTaskIssueBody({
              parentRef: provider === 'github' ? `#${item.externalId}` : item.externalKey,
              goal: (plan.body as Plan).tasks.find((p) => p.key === t.key)?.goal ?? t.title,
              criteria: t.acceptance as Array<{ id: string; text: string }>,
              blockedBy: blockers.map((b) => taskRefText(provider, b.id)),
              allowedPaths: t.allowedPaths,
            }),
            labels: taskLabels(t),
            parent: item.externalId,
          },
          `task:${t.id}:create`,
          { entityType: 'task', entityId: t.id },
        );
        if (provider === 'linear')
          for (const b of blockers)
            await this.put(
              tx,
              item,
              { op: 'relation.blocks', blocker: linkRef('task', b.id), blocked: linkRef('task', t.id) },
              `task:${t.id}:blocked-by:${b.id}`,
            );
      }
      const linked = await taskIssues(tx, superseded);
      for (const id of superseded)
        if (linked.has(id)) await this.closeTaskIssue(tx, item, { id, cycle: 1 }, 'not_planned');
    }
    await this.planComment(tx, item);

    const due = dueDate((plan.body as Plan).tasks, new Date(), config.project.timezone);
    if (config.sync.schedules_to_milestones) {
      const issues: Ref[] = [item.externalId];
      if (config.sync.subissues_for_tasks) for (const t of rows) issues.push(linkRef('task', t.id));
      if (provider === 'github') {
        await this.put(
          tx,
          item,
          {
            op: 'milestone.upsert',
            title: `${item.externalKey} · ${item.title}`.slice(0, 120),
            description: `Factory plan v${plan.version} for ${item.externalKey}.`,
            dueOn: due,
            issues,
          },
          `milestone:${plan.version}`,
          { entityType: 'milestone', entityId: item.id },
        );
      } else {
        await this.put(
          tx,
          item,
          { op: 'cycle.assign', issue: item.externalId, dueOn: due },
          `cycle:${plan.version}`,
        );
      }
    }
  }

  /**
   * The plan comment on the parent issue, edited in place as tasks move and across plan versions. A new plan is a
   * message to people (`plan-comment`, forwarded with `forward: all`); a progress edit is not (`plan-progress`).
   */
  async planComment(tx: TxContext, item: WorkItemRow, progress = false): Promise<void> {
    const config = await this.config(tx, item);
    if (!config.sync.plan_comment) return;
    const provider = item.provider as Provider;
    const [plan] = await tx.db
      .select()
      .from(plans)
      .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
    if (!plan) return;
    const body = plan.body as Plan;
    const rows = await tx.db
      .select()
      .from(tasks)
      .where(eq(tasks.planId, plan.id))
      .orderBy(asc(tasks.createdAt));
    const withIssue = await taskIssues(tx, config.sync.subissues_for_tasks ? rows.map((t) => t.id) : []);
    const text = renderPlanComment({
      version: plan.version,
      summary: body.summary,
      tasks: rows.map((t) => ({
        key: t.key,
        title: t.title,
        role: t.roleId,
        harness: t.harness,
        ref: withIssue.has(t.id) ? taskRefText(provider, t.id) : null,
        done: t.state === 'accepted',
        dependsOn: t.dependsOn,
        status: taskStatus(t),
      })),
      dueOn: config.sync.schedules_to_milestones
        ? dueDate(body.tasks, plan.createdAt, config.project.timezone)
        : null,
      risks: body.risks,
    });
    await this.put(
      tx,
      item,
      { op: 'comment.upsert', issue: item.externalId, body: text },
      `${progress ? 'plan-progress' : 'plan-comment'}:${hash(text)}`,
      { entityType: 'plan_comment', entityId: item.id },
    );
  }

  /** One comment per task, cycle and phase (do, check, act), edited in place; on the sub-issue when there is one. */
  async phaseComment(
    tx: TxContext,
    item: WorkItemRow,
    task: TaskRow,
    phase: Exclude<Phase, 'plan'>,
  ): Promise<void> {
    const config = await this.config(tx, item);
    // Docs/decisions/0060: quiet by default; the plan comment's edit shows where the task stands.
    if (!config.sync.phase_comments) return this.planComment(tx, item, true);
    const lines = await this.phaseLines(tx, item, task, phase);
    const text = renderPhaseComment({
      taskKey: task.key,
      taskTitle: task.title,
      cycle: task.cycle,
      phase,
      lines,
    });
    const onSubIssue = config.sync.subissues_for_tasks && (await hasTaskIssue(tx, task.id));
    await this.put(
      tx,
      item,
      { op: 'comment.upsert', issue: onSubIssue ? linkRef('task', task.id) : item.externalId, body: text },
      `phase:${task.id}:${task.cycle}:${phase}:${hash(text)}`,
      { entityType: 'phase_comment', entityId: stableUuid(`phase:${task.id}:${task.cycle}:${phase}`) },
    );
    // A new cycle is visible on the sub-issue's labels too.
    if (phase === 'do' && onSubIssue && task.cycle > 1)
      await this.put(
        tx,
        item,
        { op: 'issue.labels.set', issue: linkRef('task', task.id), labels: taskLabels(task) },
        `task:${task.id}:labels:${task.cycle}`,
      );
  }

  private async phaseLines(
    tx: TxContext,
    item: WorkItemRow,
    task: TaskRow,
    phase: string,
  ): Promise<string[]> {
    if (phase === 'do') {
      const lines = [`Running \`${task.roleId}\` on ${task.harness}.`];
      if (task.cycle > 1)
        lines.push(`Cycle ${task.cycle} resumes with feedback from cycle ${task.cycle - 1}.`);
      return lines;
    }
    if (phase === 'check') {
      const rows = await tx.db
        .select()
        .from(checks)
        .where(and(eq(checks.taskId, task.id), eq(checks.cycle, task.cycle)))
        .orderBy(asc(checks.createdAt));
      const latest = new Map(rows.filter((c) => !isRetiredCheck(c.name)).map((c) => [c.name, c]));
      const { project } = await loadProject(tx.db, item.projectId);
      const acceptance = await this.ctx.judgments
        .acceptanceFor(project, item, task, task.cycle)
        .catch(() => []);
      return [
        ...[...latest.values()].map(
          (c) => `- ${c.ok ? '✅' : isSkippedCheck(c) ? 'Not run' : '❌'} ${c.name}: ${c.summary}`,
        ),
        ...(acceptance.length
          ? ['', ...acceptance.map((a) => `- ${a.id}: probability met ${a.p.toFixed(2)}`)]
          : []),
      ];
    }
    const [d] = await tx.db
      .select()
      .from(decisions)
      .where(and(eq(decisions.taskId, task.id), eq(decisions.cycle, task.cycle)))
      .orderBy(desc(decisions.createdAt))
      .limit(1);
    return d
      ? [`**${d.action}**${d.ruleId ? ` (${d.ruleId})` : ''}: ${d.reason}`]
      : ['No decision recorded.'];
  }

  private async closeTaskIssue(
    tx: TxContext,
    item: WorkItemRow,
    task: Pick<TaskRow, 'id' | 'cycle'>,
    reason: 'completed' | 'not_planned',
  ): Promise<void> {
    // Per cycle: a task reopened by findings (docs/decisions/0028) closes again when it is accepted again.
    await this.put(
      tx,
      item,
      { op: 'issue.close', issue: linkRef('task', task.id), reason },
      `task:${task.id}:close${task.cycle > 1 ? `:${task.cycle}` : ''}`,
    );
  }

  /** Docs/decisions/0028: an accepted task was reopened by findings; reopen its sub-issue and untick the plan. */
  async reopenTaskIssue(tx: TxContext, item: WorkItemRow, task: TaskRow): Promise<void> {
    if (await hasTaskIssue(tx, task.id))
      await this.put(
        tx,
        item,
        { op: 'issue.reopen', issue: linkRef('task', task.id) },
        `task:${task.id}:reopen:${task.cycle}`,
      );
    await this.planComment(tx, item, true);
  }

  /** Work item settled: close every sub-issue still open; accepted tasks as completed. */
  async closeAll(tx: TxContext, item: WorkItemRow): Promise<void> {
    const rows = await tx.db.select().from(tasks).where(eq(tasks.workItemId, item.id));
    const linked = await taskIssues(
      tx,
      rows.map((t) => t.id),
    );
    for (const t of rows)
      if (linked.has(t.id))
        await this.closeTaskIssue(tx, item, t, t.state === 'accepted' ? 'completed' : 'not_planned');
    await this.planComment(tx, item, true);
  }

  /** Task left the board (accepted, failed, cancelled): close its sub-issue and tick the plan comment. */
  async taskSettled(tx: TxContext, item: WorkItemRow, task: TaskRow): Promise<void> {
    if (!TERMINAL_TASK.includes(task.state)) return;
    if (await hasTaskIssue(tx, task.id))
      await this.closeTaskIssue(tx, item, task, task.state === 'accepted' ? 'completed' : 'not_planned');
    await this.planComment(tx, item, true);
  }

  /** The parent's factory-owned labels for its current state (7.4). */
  static workItemLabels(item: Pick<WorkItemRow, 'kind' | 'state'>): string[] {
    return [
      item.kind ? `factory:kind/${item.kind}` : null,
      item.state === 'escalated' ? 'factory:blocked' : null,
    ].filter((l): l is string => l !== null);
  }

  /**
   * Whether a factory-label set on the issue may be the factory's own doing: a labels write is still queued,
   * or the set equals one of the last labels the factory wrote (an issue snapshot older than our write).
   */
  static async labelsOurs(tx: Pick<TxContext, 'db'>, item: WorkItemRow, actual: string[]): Promise<boolean> {
    const rows = await tx.db
      .select({ status: outbox.status, payload: outbox.payload })
      .from(outbox)
      .where(
        and(
          eq(outbox.projectId, item.projectId),
          eq(outbox.op, 'issue.labels.set'),
          sql`${outbox.idempotencyKey} like ${`${item.id}:%`}`,
          sql`${outbox.payload}->'op'->>'issue' = ${item.externalId}`,
        ),
      )
      .orderBy(desc(outbox.createdAt))
      .limit(5);
    if (rows.some((r) => r.status === 'pending' || r.status === 'failed')) return true;
    const key = [...actual].sort().join(',');
    return rows.some(
      (r) =>
        r.status !== 'skipped' &&
        ((r.payload as { op: { labels: string[] } }).op.labels ?? [])
          .filter((l) => l.startsWith('factory:'))
          .sort()
          .join(',') === key,
    );
  }
}

/** Where an unfinished task stands, in the plan comment (docs/decisions/0060). */
export function taskStatus(t: Pick<TaskRow, 'state' | 'cycle'>): string | null {
  if (t.state === 'accepted' || t.state === 'pending') return null;
  const state = t.state.replace(/_/g, ' ');
  return t.cycle > 1 && !['failed', 'cancelled', 'superseded'].includes(t.state)
    ? `${state} · cycle ${t.cycle}`
    : state;
}
