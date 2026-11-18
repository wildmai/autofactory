// Docs/decisions/0080: approval rules. A task run that reaches a call its role's ask rules match ends `deferred`; the
// task is held and people are asked on the issue (and every channel) and in the console. `/factory allow` or
// `/factory deny` decides; the task is ready again, and its next run resumes the session with the decision, which the
// run's approval hook hands the pending call.
import {
  type Db,
  type TxContext,
  and,
  appendEvent,
  desc,
  eq,
  inArray,
  newId,
  runs,
  tasks,
  toolApprovals,
  withTx,
  workItems,
} from '@factory/db';
import type { TaskRow, WorkItemRow } from '@factory/engine';
import { type DeferredCall, type ToolApproval, matchingAskRule } from '@factory/harness';
import { type Provider, marker } from '@factory/trackers';
import type { AppContext } from './context';
import { enqueueOutbox } from './outbox';

type ApprovalRow = typeof toolApprovals.$inferSelect;

/**
 * What the call does, as people read it: a shell command, or the tool and its whole input (a file's content, every
 * argument of an MCP tool), so a person approves what runs (docs/decisions/0086).
 */
export function callText(tool: string, input: Record<string, unknown>): string {
  const { description: _, ...rest } = input;
  if (
    tool === 'Bash' &&
    typeof input.command === 'string' &&
    Object.keys(rest).every((k) => k === 'command' || k === 'timeout' || k === 'run_in_background')
  )
    return input.command;
  const json = JSON.stringify(rest, null, 1);
  return `${tool} ${json.length > 4000 ? `${json.slice(0, 3999)}…` : json}`;
}

const REF = /^#[0-9a-f]{6,32}$/i;

/** The short reference people may give a call (`#1a2b3c`), as the first characters of its id. */
export const approvalRef = (id: string): string => `#${id.replace(/-/g, '').slice(0, 8)}`;

/** A fence longer than any backtick run in the text, so the agent's command cannot end it. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/**
 * The run deferred a call: record it as pending and hold the task, in one transaction. The `approval.ask` effect of
 * the transition tells people.
 */
export async function holdForApproval(
  ctx: AppContext,
  a: {
    task: TaskRow;
    item: WorkItemRow;
    runId: string;
    sessionId: string;
    call: DeferredCall;
    ask: string[];
  },
): Promise<void> {
  class NotHeld extends Error {}
  await withTx(ctx.database.pool, async (tx) => {
    // The same call deferred again (a session resumed without its decision) asks again, rather than leaving the task
    // held with nothing to decide (docs/decisions/0086).
    const [row] = await tx.db
      .insert(toolApprovals)
      .values({
        id: newId(),
        projectId: a.item.projectId,
        workItemId: a.item.id,
        taskId: a.task.id,
        runId: a.runId,
        sessionId: a.sessionId,
        toolUseId: a.call.id,
        tool: a.call.tool,
        input: a.call.input,
        rule: matchingAskRule(a.ask, a.call),
      })
      .onConflictDoUpdate({
        target: [toolApprovals.sessionId, toolApprovals.toolUseId],
        set: {
          runId: a.runId,
          tool: a.call.tool,
          input: a.call.input,
          status: 'pending',
          decidedBy: null,
          reason: null,
          decidedAt: null,
          createdAt: new Date(),
        },
      })
      .returning();
    await appendEvent(tx.db, {
      projectId: a.item.projectId,
      workItemId: a.item.id,
      taskId: a.task.id,
      runId: a.runId,
      type: 'tool_approval.requested',
      data: {
        key: a.task.key,
        tool: a.call.tool,
        call: callText(a.call.tool, a.call.input),
        rule: row?.rule ?? null,
      },
    });
    // A task that is no longer running (stopped as the run ended) is not held: nothing is recorded.
    const t = await ctx.engine.task(a.task.id, { type: 'run.deferred' }, { tx, data: { run_id: a.runId } });
    if (!t) throw new NotHeld();
  }).catch((err) => {
    if (!(err instanceof NotHeld)) throw err;
  });
}

/** The task's call waiting for a person, newest first; null when none waits. */
async function pendingOf(db: Db, taskId: string): Promise<ApprovalRow | null> {
  const [row] = await db
    .select()
    .from(toolApprovals)
    .where(and(eq(toolApprovals.taskId, taskId), eq(toolApprovals.status, 'pending')))
    .orderBy(desc(toolApprovals.createdAt))
    .limit(1);
  return row ?? null;
}

/** Effect `approval.ask`: one comment on the issue (forwarded to the item's channels) and an attention item. */
export async function askForApproval(tx: TxContext, item: WorkItemRow, task: TaskRow): Promise<void> {
  const row = await pendingOf(tx.db, task.id);
  if (!row) return;
  const call = callText(row.tool, row.input as Record<string, unknown>);
  const key = task.key;
  const body = [
    marker('status', { item: item.externalKey, step: `approval-${row.id}` }),
    `**Factory** is holding a step of task \`${key}\` (${task.roleId}) until a person approves it:`,
    '',
    fenced(call),
    '',
    `${row.rule ? `The role's rule \`${row.rule}\` asks first. ` : ''}Reply \`/factory allow ${key} ${approvalRef(row.id)}\` to let it run, or \`/factory deny ${key} ${approvalRef(row.id)} <why>\` to decline it; the agent then carries on where it stopped. The console's approvals list has the same choice.`,
  ].join('\n');
  await enqueueOutbox(tx.db, {
    projectId: item.projectId,
    provider: item.provider as Provider,
    op: { op: 'comment.upsert', issue: item.externalId, body },
    idempotencyKey: `${item.id}:comment:tool_approval:${row.id}`,
  });
  await appendEvent(tx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    type: 'attention.changed',
    data: { open: true, reason: `${key} waits for approval: ${call.slice(0, 200)}`, state: item.state },
  });
}

/** Effect `approval.cancel`: the held task ended (stopped, cancelled, replanned) before anyone decided. */
export async function cancelApprovals(tx: TxContext, task: TaskRow): Promise<void> {
  const cancelled = await tx.db
    .update(toolApprovals)
    .set({ status: 'cancelled', decidedAt: new Date() })
    .where(and(eq(toolApprovals.taskId, task.id), eq(toolApprovals.status, 'pending')))
    .returning({ projectId: toolApprovals.projectId });
  if (!cancelled.length) return;
  await closeAttention(tx, cancelled[0]!.projectId, task.workItemId);
}

/** The attention item was the approvals'; once none waits, it closes. Anything else that needs people keeps its own. */
async function closeAttention(tx: TxContext, projectId: string, workItemId: string): Promise<void> {
  const [now] = await tx.db
    .select({ state: workItems.state })
    .from(workItems)
    .where(eq(workItems.id, workItemId));
  const others = await tx.db
    .select({ id: toolApprovals.id })
    .from(toolApprovals)
    .where(and(eq(toolApprovals.workItemId, workItemId), eq(toolApprovals.status, 'pending')));
  if (now?.state === 'in_progress' && !others.length)
    await appendEvent(tx.db, {
      projectId,
      workItemId,
      type: 'attention.changed',
      data: { open: false, reason: null, state: now.state },
    });
}

/**
 * `/factory allow [task] [#ref]` and `/factory deny [task] [#ref] [reason]`: decide the held call and make the task
 * ready, so its next run resumes the session. The task key may be left out while only one task is held. `#ref` names
 * the call (the comment and the console give it): a decision for a call that no longer waits is refused, so it never
 * lands on a newer call nobody has seen (docs/decisions/0086). Returns why it cannot.
 */
export async function decideApproval(
  ctx: AppContext,
  tx: TxContext,
  item: WorkItemRow,
  a: { behavior: 'allow' | 'deny'; words: string[]; actor: string },
): Promise<string | null> {
  const held = await tx.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'held')));
  if (!held.length) return 'no step of this work item is waiting for approval';
  const [first = '', ...rest] = a.words;
  const named = held.find((t) => t.key.toLowerCase() === first.toLowerCase());
  let task = named;
  let words = named ? rest : a.words;
  if (!task) {
    const keys = held.map((t) => `\`${t.key}\``).join(', ');
    if (held.length > 1)
      return `several tasks wait for approval (${keys}): name one, like \`/factory ${a.behavior} ${held[0]!.key}\``;
    // With one held task, `allow` takes no other words: a word that is not its key names something else.
    if (a.behavior === 'allow' && first && !REF.test(first))
      return `no task \`${first}\` is waiting for approval; ${keys} is`;
    task = held[0]!;
    words = a.words;
  }
  const pending = await pendingOf(tx.db, task.id);
  if (!pending) return `task \`${task.key}\` has no call waiting for approval`;
  const ref = REF.test(words[0] ?? '') ? words[0]!.toLowerCase() : null;
  if (ref) {
    words = words.slice(1);
    if (!pending.id.replace(/-/g, '').startsWith(ref.slice(1)))
      return `call ${ref} of task \`${task.key}\` no longer waits; the one waiting now is ${approvalRef(pending.id)}: read it before deciding`;
  }
  const reason = a.behavior === 'deny' ? words.join(' ').trim() || null : null;
  const updated = await tx.db
    .update(toolApprovals)
    .set({
      status: a.behavior === 'allow' ? 'allowed' : 'denied',
      decidedBy: a.actor,
      reason,
      decidedAt: new Date(),
    })
    .where(and(eq(toolApprovals.id, pending.id), eq(toolApprovals.status, 'pending')))
    .returning({ id: toolApprovals.id });
  if (!updated.length) return `call ${approvalRef(pending.id)} of task \`${task.key}\` was decided already`;
  await appendEvent(tx.db, {
    projectId: item.projectId,
    workItemId: item.id,
    taskId: task.id,
    type: 'tool_approval.decided',
    data: {
      key: task.key,
      tool: pending.tool,
      call: callText(pending.tool, pending.input as Record<string, unknown>),
      decision: a.behavior,
      actor: a.actor,
      reason,
    },
  });
  await ctx.engine.task(task.id, { type: 'approval.decided' }, { tx, data: { approval: pending.id } });
  await closeAttention(tx, item.projectId, item.id);
  return null;
}

/**
 * The run that continues a held task: when the task's latest run deferred a call that is now decided, the next run
 * resumes the session with no prompt and that decision. Only that run's decisions go to the hook: an allow is for
 * one call (and the same call issued again), never for the same command in a later cycle. Null for any other run.
 */
export async function continuationOf(
  db: Db,
  task: TaskRow,
): Promise<{ decisions: ToolApproval[]; rules: string[] } | null> {
  if (!task.sessionId) return null;
  const [last] = await db
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(eq(runs.taskId, task.id))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  if (last?.status !== 'deferred') return null;
  const decided = await db
    .select()
    .from(toolApprovals)
    .where(and(eq(toolApprovals.runId, last.id), inArray(toolApprovals.status, ['allowed', 'denied'])));
  if (!decided.length) return null;
  return {
    decisions: decided.map((d) => ({
      id: d.toolUseId,
      tool: d.tool,
      input: d.input as Record<string, unknown>,
      behavior: d.status === 'allowed' ? 'allow' : 'deny',
      reason: d.reason,
    })),
    // The rules that held these calls, so the hook still answers them if the role's rules changed meanwhile: a
    // declined call is never run because its rule was removed while it waited (docs/decisions/0086).
    rules: [...new Set(decided.flatMap((d) => (d.rule ? [d.rule] : [])))],
  };
}

export type PendingApproval = {
  id: string;
  workItemId: string;
  itemKey: string;
  itemTitle: string;
  taskKey: string;
  role: string;
  tool: string;
  call: string;
  ref: string;
  rule: string | null;
  createdAt: string;
};

/** Calls waiting for a person in a project, oldest first, for the console. */
export async function pendingApprovals(db: Db, projectId: string): Promise<PendingApproval[]> {
  const rows = await db
    .select({ a: toolApprovals, task: tasks, item: workItems })
    .from(toolApprovals)
    .innerJoin(tasks, eq(tasks.id, toolApprovals.taskId))
    .innerJoin(workItems, eq(workItems.id, toolApprovals.workItemId))
    .where(and(eq(toolApprovals.projectId, projectId), eq(toolApprovals.status, 'pending')))
    .orderBy(toolApprovals.createdAt);
  return rows.map(({ a, task, item }) => ({
    id: a.id,
    workItemId: item.id,
    itemKey: item.externalKey,
    itemTitle: item.title,
    taskKey: task.key,
    role: task.roleId,
    tool: a.tool,
    call: callText(a.tool, a.input as Record<string, unknown>),
    ref: approvalRef(a.id),
    rule: a.rule,
    createdAt: a.createdAt.toISOString(),
  }));
}
