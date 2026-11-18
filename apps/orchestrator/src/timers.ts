// Docs/decisions/0083: a worker can wait. A run that reports `blocked` with `wait: { minutes, reason }` sets a timer;
// the task waits (no run slot, no cost) and the issue says until when. The schedules loop fires due timers, or a person
// ends the wait with `/factory wake`; the task is ready again and its next run resumes the session with a note.
import {
  timers,
  type Db,
  type TxContext,
  and,
  appendEvent,
  asc,
  count,
  desc,
  eq,
  lte,
  newId,
  tasks,
  withTx,
} from '@factory/db';
import type { TaskRow, WorkItemRow } from '@factory/engine';
import { type Provider, marker } from '@factory/trackers';
import type { AppContext } from './context';
import { enqueueOutbox } from './outbox';

export const MIN_WAIT_MINUTES = 5;
export const MAX_WAIT_MINUTES = 1440;
export const MAX_WAITS_PER_TASK = 3;

type TimerRow = typeof timers.$inferSelect;
export type WaitRequest = { minutes: number; reason: string };

/** The report's wait, when it counts: a blocked report, a whole number of minutes and a reason. */
export function waitOf(report: unknown): WaitRequest | null {
  const r = report as { status?: string; wait?: { minutes?: unknown; reason?: unknown } | null } | null;
  if (r?.status !== 'blocked' || !r.wait) return null;
  const minutes = Number(r.wait.minutes);
  const reason = typeof r.wait.reason === 'string' ? r.wait.reason.replace(/\s+/g, ' ').trim() : '';
  if (!Number.isFinite(minutes) || !reason) return null;
  return {
    minutes: Math.min(MAX_WAIT_MINUTES, Math.max(MIN_WAIT_MINUTES, Math.round(minutes))),
    reason: reason.length > 300 ? `${reason.slice(0, 299)}…` : reason,
  };
}

/** How many times the task has waited. */
export async function waitsOf(db: Db, taskId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(timers).where(eq(timers.taskId, taskId));
  return Number(row?.n ?? 0);
}

/**
 * The run asked to wait and the task may: record the timer and move the task to `waiting`, in one transaction. False
 * when the task has waited its limit, so the caller goes on as for any blocked report.
 */
export async function waitOnTimer(
  ctx: AppContext,
  a: { task: TaskRow; item: WorkItemRow; runId: string; sessionId: string | null; wait: WaitRequest },
  now = new Date(),
): Promise<boolean> {
  if ((await waitsOf(ctx.db, a.task.id)) >= MAX_WAITS_PER_TASK) return false;
  const fireAt = new Date(now.getTime() + a.wait.minutes * 60_000);
  const waits = await withTx(ctx.database.pool, async (tx) => {
    await tx.db.insert(timers).values({
      id: newId(),
      projectId: a.item.projectId,
      workItemId: a.item.id,
      taskId: a.task.id,
      runId: a.runId,
      sessionId: a.sessionId,
      fireAt,
      minutes: a.wait.minutes,
      reason: a.wait.reason,
    });
    await appendEvent(tx.db, {
      projectId: a.item.projectId,
      workItemId: a.item.id,
      taskId: a.task.id,
      runId: a.runId,
      type: 'timer.set',
      data: {
        key: a.task.key,
        minutes: a.wait.minutes,
        fire_at: fireAt.toISOString(),
        reason: a.wait.reason,
      },
    });
    // A task that is no longer running (stopped as the run ended) does not wait: nothing is recorded.
    const t = await ctx.engine.task(a.task.id, { type: 'run.waiting' }, { tx, data: { run_id: a.runId } });
    if (!t) throw new Refused();
    return true;
  }).catch((err) => {
    if (err instanceof Refused) return false;
    throw err;
  });
  return waits;
}

/** A transition the task's state refused: the transaction rolls back. */
class Refused extends Error {}

/** The task's pending timer, newest first. */
async function pendingTimer(db: Db, taskId: string): Promise<TimerRow | null> {
  const [row] = await db
    .select()
    .from(timers)
    .where(and(eq(timers.taskId, taskId), eq(timers.status, 'pending')))
    .orderBy(desc(timers.createdAt))
    .limit(1);
  return row ?? null;
}

const hhmm = (d: Date, timeZone: string) => {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(d);
  } catch {
    return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }
};

/** Effect `timer.set`: one short comment on the issue, so the quiet has a reason. */
export async function announceTimer(
  tx: TxContext,
  item: WorkItemRow,
  task: TaskRow,
  timeZone: string,
): Promise<void> {
  const row = await pendingTimer(tx.db, task.id);
  if (!row) return;
  const left = MAX_WAITS_PER_TASK - (await waitsOf(tx.db, task.id));
  await enqueueOutbox(tx.db, {
    projectId: item.projectId,
    provider: item.provider as Provider,
    op: {
      op: 'comment.upsert',
      issue: item.externalId,
      body: [
        marker('status', { item: item.externalKey, step: `timer-${row.id}` }),
        `**Factory**: task \`${task.key}\` (${task.roleId}) waits until ${hhmm(row.fireAt, timeZone)}, then checks again: ${row.reason}`,
        '',
        `Reply \`/factory wake ${task.key}\` to go on now.${left > 0 ? '' : ' This is its last wait; if it is still blocked then, the factory decides as for any blocked task.'}`,
      ].join('\n'),
    },
    idempotencyKey: `${item.id}:comment:timer:${row.id}`,
  });
}

/** Effect `timer.cancel`: the waiting task ended (stopped, cancelled, replanned) before its timer fired. */
export async function cancelTimers(tx: TxContext, task: TaskRow): Promise<void> {
  await tx.db
    .update(timers)
    .set({ status: 'cancelled', firedAt: new Date() })
    .where(and(eq(timers.taskId, task.id), eq(timers.status, 'pending')));
}

/**
 * Fires one timer: marks it, records it and makes the task ready. False when it was no longer pending; a timer whose
 * task no longer waits is cancelled instead, so no later run is told a wait it never had is over.
 */
async function fire(ctx: AppContext, tx: TxContext, row: TimerRow, by: string | null): Promise<boolean> {
  const done = await tx.db
    .update(timers)
    .set({ status: 'fired', firedAt: new Date(), firedBy: by })
    .where(and(eq(timers.id, row.id), eq(timers.status, 'pending')))
    .returning({ id: timers.id });
  if (!done.length) return false;
  const t = await ctx.engine.task(row.taskId, { type: 'timer.fired' }, { tx, data: { timer: row.id } });
  if (!t) {
    await tx.db.update(timers).set({ status: 'cancelled' }).where(eq(timers.id, row.id));
    return false;
  }
  await appendEvent(tx.db, {
    projectId: row.projectId,
    workItemId: row.workItemId,
    taskId: row.taskId,
    type: 'timer.fired',
    data: { reason: row.reason, by },
  });
  return true;
}

/** The schedules loop: fires every due timer, each in its own transaction. Returns how many fired. */
export async function fireDueTimers(ctx: AppContext, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(timers)
    .where(and(eq(timers.status, 'pending'), lte(timers.fireAt, now)))
    .orderBy(asc(timers.fireAt))
    .limit(100);
  let n = 0;
  for (const row of due) {
    try {
      if (await withTx(ctx.database.pool, (tx) => fire(ctx, tx, row, null))) n++;
    } catch (err) {
      ctx.logger.error({ err, timer: row.id }, 'timer did not fire');
    }
  }
  if (n) ctx.notify();
  return n;
}

/** `/factory wake [task]`: ends a wait now. The task key may be left out while one task waits. Returns why it cannot. */
export async function wakeTask(
  ctx: AppContext,
  tx: TxContext,
  item: WorkItemRow,
  a: { words: string[]; actor: string },
): Promise<string | null> {
  const waiting = await tx.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'waiting')));
  if (!waiting.length) return 'no task of this work item is waiting';
  const first = a.words[0] ?? '';
  const task = waiting.find((t) => t.key.toLowerCase() === first.toLowerCase()) ?? null;
  if (!task && (first || waiting.length > 1)) {
    const keys = waiting.map((t) => `\`${t.key}\``).join(', ');
    return first
      ? `no task \`${first}\` is waiting; ${keys} ${waiting.length === 1 ? 'is' : 'are'}`
      : `several tasks are waiting (${keys}): name one, like \`/factory wake ${waiting[0]!.key}\``;
  }
  const row = await pendingTimer(tx.db, (task ?? waiting[0]!).id);
  if (!row || !(await fire(ctx, tx, row, a.actor))) return 'that wait has already ended';
  return null;
}

/**
 * The note before a run that follows a wait: what the wait was for, who ended it, and how many waits are left. Null
 * when the task's latest timer has not fired since its last run.
 */
export async function wakeNote(db: Db, task: TaskRow): Promise<string | null> {
  const [last] = await db
    .select()
    .from(timers)
    .where(eq(timers.taskId, task.id))
    .orderBy(desc(timers.createdAt))
    .limit(1);
  if (!last || last.status !== 'fired' || last.resumedAt) return null;
  const left = MAX_WAITS_PER_TASK - (await waitsOf(db, task.id));
  return [
    '## The wait is over',
    '',
    `You asked to wait ${last.minutes} minutes for: ${last.reason}`,
    last.firedBy ? `@${last.firedBy} ended the wait early.` : 'The time is up.',
    '',
    'Check now whether that is settled. If it is, carry on with the task.',
    left > 0
      ? `If it is not and only time will settle it, report \`blocked\` with \`wait\` again (${left} more wait${left === 1 ? '' : 's'} allowed on this task); if a person has to act, report \`blocked\` with the question.`
      : 'If it is not, report `blocked` with the question; this task may not wait again.',
  ].join('\n');
}

/** Marks the fired timer as used by a run, so the note goes to that run only. */
export async function markResumed(db: Db, task: TaskRow): Promise<void> {
  const [last] = await db
    .select({ id: timers.id })
    .from(timers)
    .where(and(eq(timers.taskId, task.id), eq(timers.status, 'fired')))
    .orderBy(desc(timers.createdAt))
    .limit(1);
  if (last) await db.update(timers).set({ resumedAt: new Date() }).where(eq(timers.id, last.id));
}
