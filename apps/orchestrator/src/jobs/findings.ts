// Docs/decisions/0028: problems one task finds in another task's work reopen the task that owns them.
import type { Finding, Review, WorkReport } from '@factory/contracts';
import {
  type Db,
  and,
  checks,
  eq,
  findings,
  inArray,
  isNotNull,
  isNull,
  newId,
  type runs,
  sql,
  tasks,
} from '@factory/db';
import { type TaskRow, type WorkItemRow, routeFindings } from '@factory/engine';
import { latestRun } from '../effects';

type RunRow = typeof runs.$inferSelect;
export type RoutedForAct = { owner: string; ownerId: string; file: string; title: string };

/**
 * Stores a successful run's findings (its report's, or a reviewer's) and routes each to the task that owns the
 * file. Idempotent per run: a retried act job reads back the rows it wrote. Returns the routed ones for F1.
 */
export async function recordFindings(
  db: Db,
  task: TaskRow,
  item: WorkItemRow,
  run: RunRow,
  isReview: boolean,
): Promise<RoutedForAct[]> {
  const planTasks = await db.select().from(tasks).where(eq(tasks.planId, task.planId));
  const keyOf = new Map(planTasks.map((t) => [t.id, t.key]));
  const existing = await db.select().from(findings).where(eq(findings.runId, run.id));
  if (existing.length === 0) {
    const output = (run.output as WorkReport | Review | null) ?? null;
    const found: Finding[] =
      (isReview ? (output as Review | null)?.findings : (output as WorkReport | null)?.findings) ?? [];
    if (found.length === 0) return [];
    const routing = [];
    for (const t of planTasks) {
      const r = await latestRun({ db }, t.id);
      routing.push({
        id: t.id,
        key: t.key,
        state: t.state,
        allowedPaths: t.allowedPaths,
        filesChanged: (r?.output as { files_changed?: string[] } | null)?.files_changed ?? [],
      });
    }
    const routed = routeFindings(found, { id: task.id, allowedPaths: task.allowedPaths }, routing);
    for (const r of routed)
      existing.push(
        (
          await db
            .insert(findings)
            .values({
              id: newId(),
              workItemId: item.id,
              taskId: task.id,
              runId: run.id,
              cycle: task.cycle,
              severity: r.finding.severity,
              file: r.finding.file,
              line: r.finding.line,
              title: r.finding.title,
              detail: r.finding.detail,
              criterionId: r.finding.criterion_id,
              ownerTaskId: r.ownerId,
              status: r.status,
            })
            .returning()
        )[0]!,
      );
  }
  return existing
    .filter((f) => f.status === 'routed' && f.ownerTaskId)
    .map((f) => ({
      owner: keyOf.get(f.ownerTaskId!) ?? '?',
      ownerId: f.ownerTaskId!,
      file: f.file,
      title: f.title,
    }));
}

/** Decisions that findings started on this work item: F1, F2, C2 and C3 (policies.max_reopens). */
export async function reopensUsed(db: Db, workItemId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from decisions
        where work_item_id = ${workItemId} and rule_id in ('F1', 'F2', 'C2', 'C3', 'P1')`,
  );
  return r.rows[0]?.n ?? 0;
}

/** F1 did not apply (its limit is used up): the run's findings were not sent back, so they stay with the reporter. */
export async function unrouteRun(db: Db, runId: string): Promise<void> {
  await db
    .update(findings)
    .set({ status: 'unrouted' })
    .where(and(eq(findings.runId, runId), eq(findings.status, 'routed')));
}

/** The owner was accepted again: the findings it was reopened for are fixed. */
export async function markFixed(db: Db, ownerTaskId: string): Promise<void> {
  await db
    .update(findings)
    .set({ status: 'fixed' })
    .where(and(eq(findings.ownerTaskId, ownerTaskId), eq(findings.status, 'routed')));
}

/** For a reopened owner's prompt: the open findings routed to it, grouped by the task that reported them. */
export async function findingsFor(db: Db, task: TaskRow) {
  const rows = await db
    .select()
    .from(findings)
    .where(and(eq(findings.ownerTaskId, task.id), eq(findings.status, 'routed')));
  const groups = new Map<string, typeof rows>();
  for (const f of rows) {
    const k = `${f.taskId ?? 'checker'}:${f.cycle}`;
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  const out = [];
  for (const items of groups.values()) {
    const { taskId, cycle } = items[0]!;
    // No reporting task: the work item's checker found it (docs/decisions/0029); a failed check's log is in the detail.
    const [from] = taskId ? await db.select().from(tasks).where(eq(tasks.id, taskId)) : [];
    const failed = taskId
      ? await db
          .select()
          .from(checks)
          .where(and(eq(checks.taskId, taskId), eq(checks.cycle, cycle), eq(checks.ok, false)))
      : [];
    out.push({
      from: from ? { key: from.key, role: from.roleId } : { key: 'checker', role: 'checker' },
      items: items.map((f) => ({
        severity: f.severity,
        file: f.file,
        line: f.line,
        title: f.title,
        detail: f.detail,
      })),
      failedChecks: failed.map((c) => ({
        name: c.name,
        summary: c.summary,
        logTail: String((c.detail as { tail?: string } | null)?.tail ?? ''),
      })),
    });
  }
  return out;
}

/** For a reporter that rechecks: what it reported last cycle, and each owner's latest report summary. */
export async function recheckFor(db: Db, task: TaskRow) {
  const rows = await db
    .select()
    .from(findings)
    .where(
      and(eq(findings.taskId, task.id), eq(findings.cycle, task.cycle - 1), isNotNull(findings.ownerTaskId)),
    );
  return recheckOf(db, rows);
}

/** The same for the work item's checker (docs/decisions/0029): what its previous round sent to owners. */
export async function checkerRecheckFor(db: Db, workItemId: string, round: number) {
  const rows = await db
    .select()
    .from(findings)
    .where(
      and(
        eq(findings.workItemId, workItemId),
        isNull(findings.taskId),
        eq(findings.cycle, round - 1),
        isNotNull(findings.ownerTaskId),
      ),
    );
  return recheckOf(db, rows);
}

async function recheckOf(db: Db, rows: Array<typeof findings.$inferSelect>) {
  if (rows.length === 0) return null;
  const ownerIds = [...new Set(rows.map((f) => f.ownerTaskId!))];
  const owners = await db.select().from(tasks).where(inArray(tasks.id, ownerIds));
  const keyOf = new Map(owners.map((t) => [t.id, t.key]));
  const fixes = [];
  for (const o of owners) {
    const r = await latestRun({ db }, o.id);
    fixes.push({
      key: o.key,
      summary: String((r?.output as { summary?: string } | null)?.summary ?? '(no report)'),
    });
  }
  return {
    items: rows.map((f) => ({
      severity: f.severity,
      file: f.file,
      line: f.line,
      title: f.title,
      owner: keyOf.get(f.ownerTaskId!) ?? '?',
    })),
    fixes,
  };
}

/** A reopened owner, or a reporter rechecking after F1: its branch takes in the integration head first. */
export async function needsBranchSync(db: Db, task: TaskRow): Promise<boolean> {
  if (task.cycle <= 1) return false;
  const r = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from findings
    where (owner_task_id = ${task.id} and status = 'routed')
       or (task_id = ${task.id} and cycle = ${task.cycle - 1} and status in ('routed', 'fixed'))`);
  return (r.rows[0]?.n ?? 0) > 0;
}

/** A finding of the work item's Check phase (docs/decisions/0029), with the owner bisect found, if any. */
export type ItemFinding = { finding: Finding; ownerKey?: string | null };

/**
 * Stores the Check phase's findings for one round: the checker's (routed by file, as 0028) and failed checks
 * (routed to the merge bisect placed them on). No reporting task. Returns the blocker or major ones, routed or not.
 */
export async function recordItemFindings(
  db: Db,
  item: WorkItemRow,
  planTasks: TaskRow[],
  runId: string | null,
  round: number,
  found: ItemFinding[],
): Promise<{
  routed: Array<{ owner: string; ownerId: string; file: string; title: string }>;
  unrouted: Array<{ file: string; title: string }>;
}> {
  const routing = [];
  for (const t of planTasks) {
    const r = await latestRun({ db }, t.id);
    routing.push({
      id: t.id,
      key: t.key,
      state: t.state,
      allowedPaths: t.allowedPaths,
      filesChanged: (r?.output as { files_changed?: string[] } | null)?.files_changed ?? [],
    });
  }
  const byFile = routeFindings(
    found.filter((f) => f.ownerKey === undefined).map((f) => f.finding),
    { id: '', allowedPaths: [] },
    routing,
  );
  const placed = found
    .filter((f) => f.ownerKey !== undefined)
    .map((f) => {
      const owner = planTasks.find((t) => t.key === f.ownerKey);
      return {
        finding: f.finding,
        status: owner ? 'routed' : 'unrouted',
        ownerId: owner?.id ?? null,
      } as const;
    });
  const out = {
    routed: [] as Array<{ owner: string; ownerId: string; file: string; title: string }>,
    unrouted: [] as Array<{ file: string; title: string }>,
  };
  for (const r of [...byFile, ...placed]) {
    await db.insert(findings).values({
      id: newId(),
      workItemId: item.id,
      taskId: null,
      runId,
      cycle: round,
      severity: r.finding.severity,
      file: r.finding.file,
      line: r.finding.line,
      title: r.finding.title,
      detail: r.finding.detail,
      criterionId: r.finding.criterion_id,
      ownerTaskId: r.ownerId,
      status: r.status,
    });
    if (r.status === 'routed')
      out.routed.push({
        owner: planTasks.find((t) => t.id === r.ownerId)?.key ?? '?',
        ownerId: r.ownerId!,
        file: r.finding.file,
        title: r.finding.title,
      });
    else if (r.status === 'unrouted') out.unrouted.push({ file: r.finding.file, title: r.finding.title });
  }
  return out;
}

/** C2 did not apply: the round's findings were not sent back to their owners. */
export async function unrouteRound(db: Db, workItemId: string, round: number): Promise<void> {
  await db
    .update(findings)
    .set({ status: 'unrouted' })
    .where(
      and(
        eq(findings.workItemId, workItemId),
        isNull(findings.taskId),
        eq(findings.cycle, round),
        eq(findings.status, 'routed'),
      ),
    );
}
