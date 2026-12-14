// Docs/decisions/0033: every poll, an open issue whose work item is in this factory's run history, and on which
// nothing is queued or running, continues from the step it stopped at. Items of other factories are not touched.
import { events, and, appendEvent, eq, inArray, not, runs, sql, tasks, workItems } from '@factory/db';
import { TERMINAL_WORK_STATES, type TaskRow, type WorkItemRow } from '@factory/engine';
import type { NormalizedIssue, TrackerClient } from '@factory/trackers';
import { claimIssue, recordClaim } from './claims';
import type { AppContext, BindingRow } from './context';
import { clarifyQueued } from './jobs/intake';
import { hasLiveRun, liveLease } from './leases';

/** Item states the factory moves on its own; the others wait on a person (or are settled). */
export const RESUMABLE_ITEM_STATES = [
  'received',
  'triaging',
  'needs_info',
  'planning',
  'replanning',
  'accepting',
  'in_progress',
] as const;
const RESUMABLE_TASK_STATES = ['running', 'checking', 'deciding'] as const;
/**
 * Quiet this long, with no job and no live run in any process, before an item counts as stalled. Docs/decisions/0085:
 * one lease period; a transition commits its next job with it, so this only covers a job before its first heartbeat.
 */
export const STALL_MS = 60_000;
/** Resumes of one step without progress before the factory stops and asks a person. */
export const MAX_RESUMES = 3;

/**
 * A task whose job is gone: a run without a process fails (R2 retries it once), a check or Act job is sent again.
 * Same singleton keys as the first send, so a job that still exists absorbs it.
 */
export async function resumeTask(ctx: AppContext, t: TaskRow, error: string): Promise<string | null> {
  const [parent] = await ctx.db
    .select({ state: workItems.state, projectId: workItems.projectId })
    .from(workItems)
    .where(eq(workItems.id, t.workItemId));
  if (parent?.state !== 'in_progress') return null;
  if (t.state === 'running') {
    await ctx.db
      .update(runs)
      .set({ status: 'failed', error, endedAt: new Date() })
      .where(and(eq(runs.taskId, t.id), eq(runs.status, 'running')));
    await ctx.engine.task(t.id, { type: 'run.failed', error });
    return `${t.key}: run failed (${error})`;
  }
  if (t.state !== 'checking' && t.state !== 'deciding') return null;
  const n = (
    await ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from runs where task_id = ${t.id}`)
  ).rows[0]!.n;
  const queue = t.state === 'checking' ? 'checks' : 'act';
  await ctx.queue.send(
    queue,
    { taskId: t.id, cycle: t.cycle },
    { projectId: parent.projectId, singletonKey: `${queue}:${t.id}:${t.cycle}:${n}` },
  );
  return `${t.key}: ${queue}`;
}

/** The work item's own next job for its state (in_progress moves through its tasks instead). */
export async function resumeItemStep(ctx: AppContext, w: WorkItemRow): Promise<string | null> {
  const stamp = w.updatedAt.getTime();
  switch (w.state) {
    case 'received':
      await ctx.engine.workItem(w.id, { type: 'intake.accepted' });
      return 'intake';
    case 'triaging':
      await ctx.queue.send(
        'judge',
        { workItemId: w.id, checkpoint: 'intake.triage' },
        { singletonKey: `judge:${w.id}:intake.triage:${stamp}` },
      );
      return 'triage';
    case 'needs_info':
      // Asked already: the item waits for an answer.
      if (await clarifyQueued(ctx, w)) return null;
      await ctx.queue.send(
        'analyst',
        { workItemId: w.id },
        { projectId: w.projectId, singletonKey: `analyst:${w.id}:${stamp}` },
      );
      return 'clarify';
    case 'planning':
    case 'replanning': {
      const mode = w.state === 'planning' ? 'plan' : 'replan';
      // The previous job's note (a replan reason, the checker's findings) goes with it again.
      const last = await ctx.queue.latest('supervisor', { workItemId: w.id, mode });
      await ctx.queue.send(
        'supervisor',
        { workItemId: w.id, mode, note: (last?.note as string | null | undefined) ?? null, attempt: 1 },
        { singletonKey: `supervisor:${w.id}:${mode}:${stamp}` },
      );
      return mode;
    }
    case 'accepting':
      await ctx.queue.send(
        'integrate',
        { workItemId: w.id },
        { projectId: w.projectId, singletonKey: `integrate:${w.id}:${stamp}` },
      );
      return 'integrate';
    default:
      return null;
  }
}

/**
 * Whether this factory works the item. An item without a recorded claim (picked up before claims existed) claims
 * its issue now; when another factory's claim is earlier, the item stands down without writing to the issue.
 */
async function ownedHere(ctx: AppContext, tracker: TrackerClient, w: WorkItemRow): Promise<boolean> {
  const [claimed] = await ctx.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.workItemId, w.id), eq(events.type, 'work_item.claimed')))
    .limit(1);
  if (claimed) return true;
  const o = await claimIssue(ctx, tracker, w, { strangers: false });
  await recordClaim(ctx, w, o);
  if (o.owner === 'self') return true;
  ctx.logger.warn(
    { work_item: w.id, issue: w.externalKey, reason: o.reason },
    'work item left to another factory',
  );
  await ctx.engine.workItem(w.id, { type: 'claim.lost', reason: o.reason });
  return false;
}

/**
 * The resume pass of one binding's poll. Open items without a recorded claim settle ownership first. `issues` holds what the poll just read, by external id; an item whose
 * issue was not read, or is closed (intake cancels it), is left alone. Items are independent: one failing to resume
 * does not stop the others. Returns the number of items resumed.
 */
export async function resumeStalled(
  ctx: AppContext,
  binding: BindingRow,
  tracker: TrackerClient,
  issues: Map<string, NormalizedIssue>,
  at?: Date,
): Promise<number> {
  const now = at ?? new Date();
  const items = await ctx.db
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.projectId, binding.projectId),
        eq(workItems.provider, binding.provider),
        not(inArray(workItems.state, [...TERMINAL_WORK_STATES])),
      ),
    );
  if (!items.length) return 0;
  const resumable = new Set<string>(RESUMABLE_ITEM_STATES);
  // Docs/decisions/0085: an active job whose heartbeat lapsed belongs to a dead process and keeps nothing busy.
  const busy = await busyIds(ctx);

  let resumed = 0;
  for (const w of items as WorkItemRow[]) {
    if (issues.get(w.externalId)?.state !== 'open') continue;
    try {
      // Every open item settles its ownership, including those waiting on a person.
      if (!(await ownedHere(ctx, tracker, w)) || !resumable.has(w.state)) continue;
      if (busy.has(w.id) || ctx.runs.hasLive(w.id) || (await hasLiveRun(ctx.db, w.id, at))) continue;
      const open = (await ctx.db
        .select()
        .from(tasks)
        .where(
          and(eq(tasks.workItemId, w.id), inArray(tasks.state, [...RESUMABLE_TASK_STATES])),
        )) as TaskRow[];
      if (open.some((t) => busy.has(t.id))) continue;
      const since = Math.max(w.updatedAt.getTime(), ...open.map((t) => t.updatedAt.getTime()));
      if (now.getTime() - since < STALL_MS) continue;
      if (await resume(ctx, w, open, new Date(since))) resumed++;
    } catch (err) {
      ctx.logger.error({ err, work_item: w.id, issue: w.externalKey }, 'resume failed');
    }
  }
  if (resumed) ctx.notify();
  return resumed;
}

/** Items and tasks a queued job, or an active job whose process is alive, keeps busy. */
async function busyIds(ctx: AppContext): Promise<Set<string>> {
  const busy = new Set<string>();
  for (const j of await ctx.queue.queued())
    if (j.state !== 'active' || j.alive)
      for (const k of ['workItemId', 'taskId'] as const)
        if (typeof j.data[k] === 'string') busy.add(j.data[k]);
  return busy;
}

/**
 * Docs/decisions/0086: the lease loop's sweep, between polls. Runs whose lease lapsed belong to a process that died:
 * they are failed (any run, a control run too), and their items resume by the poll's rules (nothing queued, no live
 * run anywhere), without waiting for the poll or for the stall period: a lapsed lease already proves the quiet.
 * Returns how many items it resumed.
 */
export async function reapDeadRuns(ctx: AppContext): Promise<number> {
  const dead = (
    await ctx.db
      .select({ id: runs.id, workItemId: runs.workItemId })
      .from(runs)
      .where(and(eq(runs.status, 'running'), not(liveLease())))
  ).filter((r) => !ctx.runs.isLive(r.id));
  if (!dead.length) return 0;
  for (const r of dead)
    await ctx.db
      .update(runs)
      .set({ status: 'failed', error: 'run_lost', endedAt: new Date() })
      .where(and(eq(runs.id, r.id), eq(runs.status, 'running')));
  const busy = await busyIds(ctx);
  const resumable = new Set<string>(RESUMABLE_ITEM_STATES);
  let resumed = 0;
  for (const id of new Set(dead.map((r) => r.workItemId))) {
    try {
      const [w] = (await ctx.db.select().from(workItems).where(eq(workItems.id, id))) as WorkItemRow[];
      if (
        !w ||
        !resumable.has(w.state) ||
        busy.has(w.id) ||
        ctx.runs.hasLive(w.id) ||
        (await hasLiveRun(ctx.db, w.id))
      )
        continue;
      const open = (await ctx.db
        .select()
        .from(tasks)
        .where(
          and(eq(tasks.workItemId, w.id), inArray(tasks.state, [...RESUMABLE_TASK_STATES])),
        )) as TaskRow[];
      if (open.some((t) => busy.has(t.id))) continue;
      const since = Math.max(w.updatedAt.getTime(), ...open.map((t) => t.updatedAt.getTime()));
      if (await resume(ctx, w, open, new Date(since))) resumed++;
    } catch (err) {
      ctx.logger.error({ err, work_item: id }, 'resume after a dead run failed');
    }
  }
  ctx.logger.info({ runs: dead.length, resumed }, 'runs of a dead process recovered');
  if (resumed) ctx.notify();
  return resumed;
}

async function resume(ctx: AppContext, w: WorkItemRow, open: TaskRow[], since: Date): Promise<boolean> {
  const tries = await ctx.db.execute<{ type: string }>(sql`
    select type from events where work_item_id = ${w.id} and type in ('work_item.resumed', 'work_item.stalled')
      and data->>'since' = ${since.toISOString()}`);
  if (tries.rows.some((r) => r.type === 'work_item.stalled')) return false;
  const base = { projectId: w.projectId, workItemId: w.id };
  if (tries.rows.length >= MAX_RESUMES) {
    const reason = `Stalled in ${w.state}: resumed ${MAX_RESUMES} times and nothing moved. The factory log says why; \`/factory retry\` tries again.`;
    await appendEvent(ctx.db, {
      ...base,
      type: 'work_item.stalled',
      data: { since: since.toISOString(), state: w.state },
    });
    ctx.logger.warn({ work_item: w.id, issue: w.externalKey, state: w.state }, 'work item stalled');
    await ctx.engine.workItem(w.id, { type: 'stalled', reason });
    return false;
  }
  const steps: string[] = [];
  if (w.state === 'in_progress') {
    for (const t of open) {
      const step = await resumeTask(ctx, t, 'run_lost');
      if (step) steps.push(step);
    }
  } else {
    const step = await resumeItemStep(ctx, w);
    if (step) steps.push(step);
  }
  if (!steps.length) return false;
  await appendEvent(ctx.db, {
    ...base,
    type: 'work_item.resumed',
    data: { since: since.toISOString(), state: w.state, steps },
  });
  ctx.logger.info(
    { work_item: w.id, issue: w.externalKey, state: w.state, steps },
    'resumed stalled work item',
  );
  return true;
}
