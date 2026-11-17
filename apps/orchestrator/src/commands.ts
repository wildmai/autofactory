// Section 7.5: commands from tracker comments and the console, stored in `commands` and applied through the engine.
import { type TxContext, appendEvent, commands, eq, newId, withTx, workItems } from '@factory/db';
import { type WorkItemEvent, type WorkItemRow, approvalState } from '@factory/engine';
import { type ParsedCommand, type Provider, marker } from '@factory/trackers';
import { decideApproval } from './approvals';
import { type AppContext, configOf, loadProject } from './context';
import { enqueueOutbox } from './outbox';
import { restorePreference } from './preference-review';
import { forgetPreference, queueLearn } from './preferences';
import { dailyCapReached, limitOf, limitText, refreshSpent } from './spend';
import { wakeTask } from './timers';

export type CommandResult = { id: string; accepted: boolean; reason: string | null; duplicate: boolean };

function toEvent(c: ParsedCommand & { ok: true }, hasWriteAccess: boolean): WorkItemEvent | null {
  switch (c.command) {
    case 'approve':
      return { type: 'command.approve', hasWriteAccess };
    case 'replan':
      return { type: 'command.replan', hasWriteAccess, note: c.args[0] ?? '' };
    case 'retry':
      return { type: 'command.retry', hasWriteAccess };
    case 'pause':
      return { type: 'command.pause' };
    case 'resume':
      return { type: 'command.resume' };
    case 'stop':
      return { type: 'command.stop' };
    case 'type':
      return { type: 'command.type', hasWriteAccess, kind: c.args[0] as 'feature' };
    case 'budget':
    case 'forget':
    case 'restore':
    case 'wake':
    case 'allow':
    case 'deny':
      return null;
  }
}

/**
 * Stores the command (deduplicated by source id) and applies it in the same transaction. A command that
 * the current state does not accept is stored with accepted = false and the reason. When `reply` is set the
 * acknowledgement goes out as a comment through the outbox.
 */
export async function applyCommand(
  ctx: AppContext,
  a: {
    item: WorkItemRow;
    actor: string;
    sourceId: string;
    parsed: ParsedCommand;
    hasWriteAccess: boolean;
    reply: boolean;
  },
): Promise<CommandResult> {
  const id = newId();
  const result = await withTx(ctx.database.pool, async (tx): Promise<CommandResult> => {
    const inserted = await tx.db
      .insert(commands)
      .values({
        id,
        workItemId: a.item.id,
        sourceCommentId: a.sourceId,
        actor: a.actor,
        command: a.parsed.command,
        args: a.parsed.args,
        accepted: false,
      })
      .onConflictDoNothing()
      .returning({ id: commands.id });
    if (!inserted.length) return { id, accepted: false, reason: 'already handled', duplicate: true };

    let reason: string | null = null;
    if (!a.parsed.ok) reason = a.parsed.reason;
    else if (!a.hasWriteAccess) reason = `@${a.actor} needs write access to the repository to run commands`;
    else reason = await dispatch(ctx, tx, a.item, a.parsed, a.actor);

    const accepted = reason === null;
    await tx.db.update(commands).set({ accepted, reason }).where(eq(commands.id, id));
    // Docs/decisions/0048: a replan note may decide something for later work too.
    if (accepted && a.parsed.ok && a.parsed.command === 'replan' && a.parsed.args[0] && a.actor !== FACTORY)
      await queueLearn(
        ctx,
        a.item,
        { commentId: a.sourceId, author: a.actor, body: a.parsed.args[0], kind: 'replan' },
        tx,
      );
    await appendEvent(tx.db, {
      projectId: a.item.projectId,
      workItemId: a.item.id,
      type: 'command.received',
      data: { command: a.parsed.command, args: a.parsed.args, actor: a.actor, accepted, reason },
    });
    if (a.reply) {
      const line = `/factory ${[a.parsed.command, ...a.parsed.args].join(' ')}`.trim();
      await enqueueOutbox(tx.db, {
        projectId: a.item.projectId,
        provider: a.item.provider as Provider,
        op: {
          op: 'comment.upsert',
          issue: a.item.externalId,
          body: `${marker('status', { item: a.item.externalKey, step: `command-${id}` })}\n**Factory** ${
            accepted ? `ran \`${line}\` for @${a.actor}.` : `did not run \`${line}\`: ${reason}.`
          }`,
        },
        idempotencyKey: `${a.item.id}:command:${a.sourceId}`,
      });
    }
    return { id, accepted, reason, duplicate: false };
  });
  ctx.notify();
  return result;
}

/** The actor of commands a watcher gives by itself (docs/decisions/0060). */
export const FACTORY = 'factory';

async function dispatch(
  ctx: AppContext,
  tx: TxContext,
  item: WorkItemRow,
  c: ParsedCommand & { ok: true },
  actor: string,
): Promise<string | null> {
  if (c.command === 'allow' || c.command === 'deny')
    return decideApproval(ctx, tx, item, { behavior: c.command, words: c.args, actor });
  if (c.command === 'wake') return wakeTask(ctx, tx, item, { words: c.args, actor });
  if (c.command === 'restore')
    return restorePreference(tx, {
      projectId: item.projectId,
      workItemId: item.id,
      number: Number(c.args[0]),
      actor,
    });
  if (c.command === 'forget')
    return forgetPreference(tx, {
      projectId: item.projectId,
      workItemId: item.id,
      number: Number(c.args[0]),
      actor,
    });
  if (c.command === 'budget') {
    const [row] = await tx.db.select().from(workItems).where(eq(workItems.id, item.id)).for('update');
    // Docs/decisions/0064: `unlimited` (null) is above every amount.
    const usd = c.args[0] === 'unlimited' ? null : Number(c.args[0]);
    if (!row || limitOf(usd) <= limitOf(row.budgetUsd))
      return `the budget is already ${limitText(row?.budgetUsd ?? 0)}; \`budget\` only raises it`;
    await tx.db
      .update(workItems)
      .set({ budgetUsd: usd === null ? null : usd.toFixed(4) })
      .where(eq(workItems.id, item.id));
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'budget.raised',
      data: { from: row.budgetUsd === null ? null : Number(row.budgetUsd), to: usd, actor },
    });
    return null;
  }
  // Docs/decisions/0030: a retry with the budget spent fails its budget check at once and escalates again.
  if (c.command === 'retry') {
    const { spent, budget } = await refreshSpent(tx.db, item.id);
    if (spent >= budget)
      return `the budget is spent ($${spent.toFixed(2)} of $${budget.toFixed(2)}). Raise it first with \`/factory budget <usd>\` (more than $${budget.toFixed(2)}, or \`unlimited\`), then \`/factory retry\``;
    const config = configOf((await loadProject(tx.db, item.projectId)).project);
    if (await dailyCapReached(tx.db, item.projectId, config))
      return `the daily spending cap (${limitText(config.budgets.daily_usd)}) is reached; retry after midnight (${config.project.timezone}) or raise \`budgets.daily_usd\` (or make it unlimited)`;
  }
  const event = toEvent(c, true);
  if (!event) return 'nothing to do';
  // Docs/decisions/0060: the factory's own commands (a watcher's replan) neither earn nor spend autonomy (0050).
  const moved = await ctx.engine.workItem(item.id, event, {
    tx,
    data: actor === FACTORY ? { actor, by: 'factory' } : { actor },
  });
  if (!moved) {
    const [now] = await tx.db
      .select({ state: workItems.state })
      .from(workItems)
      .where(eq(workItems.id, item.id));
    if (c.command === 'approve' && now?.state === 'escalated')
      return approveRefusal(await approvalState(tx, item.id));
    return `\`${c.command}\` does not apply while the item is ${now?.state ?? 'unknown'}`;
  }
  return null;
}

/** Why `/factory approve` cannot accept an escalated item (docs/decisions/0021). */
function approveRefusal(a: { blocked: string[]; unfinished: string[] }): string {
  const list = (keys: string[]) => keys.map((k) => `\`${k}\``).join(', ');
  if (a.blocked.length)
    return `a failed run or required check cannot be accepted (${list(a.blocked)}). Use \`/factory retry\` or \`/factory replan <note>\``;
  return `there is nothing to accept yet (not finished: ${list(a.unfinished)}). Use \`/factory retry\` to continue or \`/factory replan <note>\``;
}
