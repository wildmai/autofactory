// Docs/decisions/0060: watchers. Event sources the factory did not watch, each acting by itself and staying quiet
// otherwise: the factory's open pull request (CI, a stale branch), people who do not answer, and follow-ups that
// workers report.
import { type CheckOutcome, commandChecks, runCommandCheck } from '@factory/checks';
import {
  events,
  and,
  appendEvent,
  commands,
  desc,
  eq,
  findings,
  inArray,
  like,
  runs,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import type { WorkItemRow } from '@factory/engine';
import { type Provider, type PullRequestState, marker } from '@factory/trackers';
import { integrationBranch, slugKey } from '@factory/workspace';
import { prNumberOf } from './autonomy';
import { FACTORY, applyCommand } from './commands';
import { type AppContext, loadProject } from './context';
import { mayPropose, proposalMarkerOf } from './noise';
import { enqueueOutbox } from './outbox';
import { projectPath } from './project-dir';
import { spentSince } from './spend';

export type PrRefreshData = { workItemId: string };

const comment = (item: WorkItemRow, step: string, text: string) =>
  `${marker('status', { item: item.externalKey, step })}\n**Factory** ${text}`;

/**
 * The factory's open pull request, read by the poll and the webhooks (0050–0052): CI failing on its head commit is a
 * replan, as the factory, once per head and with no count limit (docs/decisions/0063: the budget ends it); a branch behind or conflicting with the default branch is a `pr-refresh` job.
 * Returns whether the item moved.
 */
export async function watchPullRequest(
  ctx: AppContext,
  item: WorkItemRow,
  number: string,
  pr: PullRequestState,
): Promise<boolean> {
  const { config } = await loadProject(ctx.db, item.projectId);
  if (!config.policies.watch_pull_requests) return false;
  if (pr.checks?.state === 'failing' && pr.headSha) return ciFailed(ctx, item, number, pr);
  if (pr.mergeable === 'conflicting' || pr.mergeable === 'behind')
    await ctx.queue.send('pr-refresh', { workItemId: item.id } satisfies PrRefreshData, {
      singletonKey: `pr-refresh:${item.id}`,
    });
  return false;
}

async function ciFailed(ctx: AppContext, item: WorkItemRow, number: string, pr: PullRequestState) {
  const sha = pr.headSha as string;
  const failing = pr.checks?.failing ?? [];
  const list = failing.map((f) => (f.url ? `${f.name} (${f.url})` : f.name)).join(', ') || 'a check';
  const [last] = await ctx.db
    .select({ at: commands.createdAt })
    .from(commands)
    .where(
      and(
        eq(commands.workItemId, item.id),
        like(commands.sourceCommentId, 'ci:%'),
        eq(commands.accepted, true),
      ),
    )
    .orderBy(desc(commands.createdAt))
    .limit(1);
  // Docs/decisions/0063: the budget ends the replans (planning and every run check it). A replan whose work spent
  // nothing would go round for free, so then the pull request stays as it is, and people hear about it once per head.
  if (last && (await spentSince(ctx.db, { workItemId: item.id, since: last.at })) <= 0) {
    await enqueueOutbox(ctx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: {
        op: 'comment.upsert',
        issue: item.externalId,
        body: comment(
          item,
          `ci-${sha.slice(0, 12)}`,
          `sees CI failing on the pull request again (${list}), and its last replan for CI spent nothing, so it leaves this to a person. Say what should change, or \`/factory replan <note>\`.`,
        ),
      },
      idempotencyKey: `${item.id}:comment:ci:${sha}`,
    });
    return false;
  }
  const note = [
    `CI failed on the pull request's head commit ${sha.slice(0, 12)}: ${list}.`,
    'Find the cause in the failing checks and fix it. Do not skip or delete a failing test.',
  ].join(' ');
  const r = await applyCommand(ctx, {
    item,
    actor: FACTORY,
    sourceId: `ci:${number}:${sha}`,
    parsed: { ok: true, command: 'replan', args: [note] },
    hasWriteAccess: true,
    reply: false,
  });
  if (!r.accepted) return false;
  await enqueueOutbox(ctx.db, {
    projectId: item.projectId,
    provider: item.provider as Provider,
    op: {
      op: 'comment.upsert',
      issue: item.externalId,
      body: comment(
        item,
        `ci-${sha.slice(0, 12)}`,
        `saw CI fail on the pull request (${list}) and is planning a fix.`,
      ),
    },
    idempotencyKey: `${item.id}:comment:ci:${sha}`,
  });
  return true;
}

export type RefreshOutcome = 'current' | 'pushed' | 'conflict' | 'checks_failed' | 'skipped';

/**
 * Brings the item's integration branch up to date with the default branch: merges it in the merge worktree, runs the
 * required checks on the result, then pushes. A conflict or a failed check pushes nothing and tells people. Once per
 * head and base commit (`pr.refreshed`), so the poll does not repeat a refresh that cannot succeed.
 */
export async function prRefreshJob(ctx: AppContext, d: PrRefreshData): Promise<RefreshOutcome> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, d.workItemId));
  if (!item || item.state !== 'awaiting_approval') return 'skipped';
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const ws = await ctx.workspace(project);
  // Docs/decisions/0061: what people pushed to the branch is part of the head being refreshed.
  await ws.pullIntegration(item.externalKey);
  const defaultBranch = config.project.default_branch;
  const head = await ws.head(integrationBranch(item.externalKey));
  const base = await ws.head(`origin/${defaultBranch}`);
  const [last] = await ctx.db
    .select({ data: events.data })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'pr.refreshed')))
    .orderBy(desc(events.id))
    .limit(1);
  const seen = last?.data as { head?: string; base?: string } | undefined;
  if (seen?.head === head && seen.base === base) return 'skipped';

  const merged = await ws.mergeDefault(item.externalKey);
  let outcome: RefreshOutcome;
  let failed: CheckOutcome[] = [];
  if (!merged.ok) outcome = 'conflict';
  else if (merged.commit === merged.before) outcome = 'current';
  else {
    const checks = commandChecks(config.checks).filter((c) => c.required);
    if (checks.length) {
      const dir = await ws.probeWorktree(item.externalKey, merged.commit);
      const logDir = projectPath(
        ctx,
        project,
        'runs',
        slugKey(item.externalKey),
        'refresh',
        merged.base.slice(0, 12),
      );
      for (const c of checks) failed.push(await runCommandCheck(c, { cwd: dir, logDir }));
      failed = failed.filter((r) => !r.ok);
    }
    if (failed.length) {
      await ws.resetIntegration(item.externalKey, merged.before);
      outcome = 'checks_failed';
    } else {
      await ws.pushIntegration(item.externalKey);
      outcome = 'pushed';
    }
  }

  const branch = integrationBranch(item.externalKey);
  const text =
    outcome === 'pushed'
      ? `brought the pull request up to date with \`${defaultBranch}\`; the required checks pass on the result.`
      : outcome === 'conflict'
        ? `cannot bring the pull request up to date with \`${defaultBranch}\`: ${
            merged.ok ? '' : merged.conflicts.map((f) => `\`${f}\``).join(', ')
          } conflict. Nothing was pushed. A person resolves it on \`${branch}\` (merge \`${defaultBranch}\` into it and push), or says what should change.`
        : outcome === 'checks_failed'
          ? `merged \`${defaultBranch}\` into the pull request's branch, but then ${failed
              .map((f) => `\`${f.name}\``)
              .join(
                ', ',
              )} failed, so nothing was pushed. Say what should change, or \`/factory replan <note>\`.`
          : null;
  const attention = outcome === 'conflict' || outcome === 'checks_failed';
  await withTx(ctx.database.pool, async (tx) => {
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'pr.refreshed',
      data: {
        head,
        base,
        outcome,
        ...(merged.ok ? {} : { conflicts: merged.conflicts }),
        ...(failed.length ? { failed: failed.map((f) => f.name) } : {}),
      },
    });
    if (text)
      await enqueueOutbox(tx.db, {
        projectId: item.projectId,
        provider: item.provider as Provider,
        op: {
          op: 'comment.upsert',
          issue: item.externalId,
          body: comment(item, `refresh-${base.slice(0, 12)}`, text),
        },
        idempotencyKey: `${item.id}:comment:${attention ? 'stale' : 'refreshed'}:${head.slice(0, 12)}:${base.slice(0, 12)}`,
      });
    if (attention)
      await appendEvent(tx.db, {
        projectId: item.projectId,
        workItemId: item.id,
        type: 'attention.changed',
        data: { open: true, reason: `The pull request ${text}`, state: item.state },
      });
  });
  ctx.logger.info({ item: item.externalKey, outcome, base }, 'pull request refresh');
  ctx.notify();
  return outcome;
}

// ---------------------------------------------------------------------------------------------------------------
// People who do not answer

const WAITING = ['needs_info', 'awaiting_human', 'awaiting_approval', 'escalated'] as const;
const HOUR = 3_600_000;

const span = (ms: number) => {
  const h = Math.round(ms / HOUR);
  return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hour${h === 1 ? '' : 's'}`;
};

export type ReminderResult = { reminded: number; proceeded: number };

/**
 * Every item waiting on a person gets a reminder after `policies.reminders.after_hours` without a word from anyone,
 * then again every `after_hours`, at most `max` times. A `needs_info` item that is still unanswered `after_hours`
 * after the last one goes ahead (`wait.expired`) when `proceed_without_answer` is on. Run by the watch loop.
 */
export async function remindWaiting(ctx: AppContext, now = new Date()): Promise<ReminderResult> {
  const out: ReminderResult = { reminded: 0, proceeded: 0 };
  const waiting = await ctx.db
    .select()
    .from(workItems)
    .where(inArray(workItems.state, [...WAITING]));
  for (const item of waiting) {
    const { config } = await loadProject(ctx.db, item.projectId);
    const r = config.policies.reminders;
    if (!r.after_hours) continue;
    const after = r.after_hours * HOUR;
    const [entered] = await ctx.db
      .select({ id: events.id, at: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.workItemId, item.id),
          eq(events.type, 'work_item.state'),
          sql`${events.data}->>'to' = ${item.state}`,
        ),
      )
      .orderBy(desc(events.id))
      .limit(1);
    if (!entered) continue;
    const since = await ctx.db
      .select({ type: events.type, at: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.workItemId, item.id),
          inArray(events.type, ['reminder.sent', 'message.received']),
          sql`${events.id} > ${entered.id}`,
        ),
      )
      .orderBy(desc(events.id));
    const sent = since.filter((e) => e.type === 'reminder.sent').length;
    const touched = since[0]?.at ?? entered.at;
    if (now.getTime() - touched.getTime() < after) continue;
    const waited = span(now.getTime() - entered.at.getTime());

    if (sent < r.max) {
      const n = sent + 1;
      const last = n === r.max && item.state === 'needs_info' && r.proceed_without_answer;
      const text = await reminderText(ctx, item, waited, last ? r.after_hours : null);
      await withTx(ctx.database.pool, async (tx) => {
        await enqueueOutbox(tx.db, {
          projectId: item.projectId,
          provider: item.provider as Provider,
          op: {
            op: 'comment.upsert',
            issue: item.externalId,
            body: comment(item, `reminder-${entered.id}-${n}`, text),
          },
          idempotencyKey: `${item.id}:comment:reminder:${entered.id}:${n}`,
        });
        await appendEvent(tx.db, {
          projectId: item.projectId,
          workItemId: item.id,
          type: 'reminder.sent',
          data: { state: item.state, n, of: r.max, entered: entered.id },
        });
      });
      out.reminded += 1;
      continue;
    }
    if (item.state !== 'needs_info' || !r.proceed_without_answer) continue;
    const moved = await withTx(ctx.database.pool, async (tx) => {
      const t = await ctx.engine.workItem(
        item.id,
        { type: 'wait.expired' },
        { tx, data: { by: 'factory', reminders: sent } },
      );
      if (!t) return false;
      await enqueueOutbox(tx.db, {
        projectId: item.projectId,
        provider: item.provider as Provider,
        op: {
          op: 'comment.upsert',
          issue: item.externalId,
          body: comment(
            item,
            `proceeding-${entered.id}`,
            `had no answer in ${waited} and ${sent} reminder${sent === 1 ? '' : 's'}, so it goes ahead: it plans with best practice and states what it assumed. A reply still steers the work.`,
          ),
        },
        idempotencyKey: `${item.id}:comment:proceeding:${entered.id}`,
      });
      return true;
    });
    if (moved) out.proceeded += 1;
  }
  if (out.reminded || out.proceeded) ctx.notify();
  return out;
}

async function reminderText(
  ctx: AppContext,
  item: WorkItemRow,
  waited: string,
  proceedAfterHours: number | null,
): Promise<string> {
  if (item.state === 'needs_info')
    return [
      `is still waiting for answers to the questions above (asked ${waited} ago).`,
      proceedAfterHours !== null
        ? `Without an answer in ${proceedAfterHours} hours, it goes ahead with best practice and states what it assumed.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
  if (item.state === 'awaiting_approval') {
    const number = await prNumberOf(ctx.db, item.id);
    const pr = number ? (item.provider === 'github' ? `#${number}` : `pull request ${number}`) : 'the work';
    return `has had ${pr} ready for review for ${waited}. Approve it with \`/factory approve\` or merge it, or say what should change.`;
  }
  const [attention] = await ctx.db
    .select({ data: events.data })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'attention.changed')))
    .orderBy(desc(events.id))
    .limit(1);
  const reason = (attention?.data as { reason?: string | null } | undefined)?.reason;
  return `has been waiting for a person for ${waited}${reason ? `: ${reason}` : '.'}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Follow-ups

const followUpsOf = (output: unknown): unknown[] => {
  const f = (output as { follow_ups?: unknown } | null)?.follow_ups;
  return Array.isArray(f) ? f : [];
};

/** The proposed issue's label: it carries no trigger label, so nothing starts until a person adds it. */
export const PROPOSED_LABEL = 'factory:proposed';

/**
 * Items that reached approval (or were merged by the factory in the last day) and were not checked yet: the
 * `follow_ups` their accepted tasks reported, and the minor findings left open, become one issue labelled
 * `factory:proposed`. One per item (`follow_ups.checked`), and only with `policies.propose_follow_ups`.
 */
export async function proposeFollowUps(ctx: AppContext, now = new Date()): Promise<number> {
  const candidates = await ctx.db
    .select()
    .from(workItems)
    .where(
      sql`(${workItems.state} = 'awaiting_approval' or (${workItems.state} = 'done' and ${workItems.updatedAt} > ${new Date(now.getTime() - 24 * HOUR)}))
        and not exists (select 1 from events e where e.work_item_id = ${workItems.id} and e.type = 'follow_ups.checked')`,
    );
  let opened = 0;
  for (const item of candidates) {
    const { config } = await loadProject(ctx.db, item.projectId);
    if (!config.policies.propose_follow_ups) continue;
    const reported = await ctx.db
      .select({ output: runs.output })
      .from(runs)
      .innerJoin(tasks, eq(tasks.id, runs.taskId))
      .where(and(eq(runs.workItemId, item.id), eq(tasks.state, 'accepted'), eq(runs.outputValid, true)));
    const items = new Map<string, string>();
    for (const r of reported)
      for (const f of followUpsOf(r.output))
        if (typeof f === 'string' && f.trim() && !items.has(f.trim().toLowerCase()))
          items.set(f.trim().toLowerCase(), f.trim());
    const minor = await ctx.db
      .select({ title: findings.title, file: findings.file, line: findings.line })
      .from(findings)
      .where(
        and(eq(findings.workItemId, item.id), eq(findings.severity, 'minor'), eq(findings.status, 'open')),
      );
    for (const f of minor) {
      const text = `${f.title} (${f.file}${f.line === null ? '' : `:${f.line}`})`;
      items.set(text.toLowerCase(), text);
    }
    // Docs/decisions/0084: a feature people keep not wanting goes quiet.
    const quiet = items.size > 0 && !(await mayPropose(ctx.db, item.projectId, 'follow_ups'));
    // While quiet the item stays unchecked, so its follow-ups are proposed if the feature resumes while the item
    // still waits for approval (or within the day after it is done) (docs/decisions/0086).
    if (quiet) continue;
    await withTx(ctx.database.pool, async (tx) => {
      if (items.size)
        await enqueueOutbox(tx.db, {
          projectId: item.projectId,
          provider: item.provider as Provider,
          op: {
            op: 'issue.create',
            title: `Follow-ups from ${item.externalKey}: ${item.title}`.slice(0, 240),
            body: [
              `<!-- factory:v1 ${proposalMarkerOf(item.id)} -->`,
              `While working on ${item.provider === 'github' ? `#${item.externalId}` : item.url}, the factory noted these follow-ups:`,
              '',
              ...[...items.values()].map((t) => `- [ ] ${t}`),
              '',
              `Nothing starts until someone adds the \`${config.triggers.label}\` label. Edit the list first to keep only what is worth doing.`,
            ].join('\n'),
            labels: [PROPOSED_LABEL],
          },
          idempotencyKey: `${item.id}:proposal`,
        });
      await appendEvent(tx.db, {
        projectId: item.projectId,
        workItemId: item.id,
        type: 'follow_ups.checked',
        data: { proposed: items.size },
      });
    });
    if (items.size) opened += 1;
  }
  return opened;
}
