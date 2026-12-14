// Docs/decisions/0050: what happens to the factory's pull requests, and the autonomy a project earns from it. The
// factory sees a person merge or close its PR (reconcile polls items awaiting approval), and a kind of work whose
// recent PRs people approved unchanged may merge without one, within the limits the project sets.
import { type Db, and, eq, like, outbox, sql, trackerLinks } from '@factory/db';
import type { WorkItemRow } from '@factory/engine';
import type { FactoryConfig } from '@factory/registry';
import type { PullRequestState, TrackerClient } from '@factory/trackers';
import { applyCommand } from './commands';
import type { AppContext } from './context';
import { watchPullRequest } from './watchers';

const SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;

/** Items awaiting approval whose PR a person merged or closed move on (done, or rejected). */
export async function pollPullRequests(
  ctx: AppContext,
  tracker: TrackerClient,
  items: WorkItemRow[],
  numbers?: ReadonlyMap<string, string | null>,
): Promise<number> {
  let moved = 0;
  for (const w of items.filter((i) => i.state === 'awaiting_approval'))
    if (await syncPullRequest(ctx, tracker, w, numbers)) moved += 1;
  if (moved) ctx.notify();
  return moved;
}

/** The number of the pull request the factory opened for a work item, or null. */
export async function prNumberOf(db: Db, workItemId: string): Promise<string | null> {
  const [link] = await db
    .select({ n: trackerLinks.externalNumber })
    .from(trackerLinks)
    .where(and(eq(trackerLinks.entityType, 'pr'), eq(trackerLinks.entityId, workItemId)));
  return link?.n ?? null;
}

/** The work item whose pull request has this number in the project, or null (docs/decisions/0052). */
export async function itemForPr(db: Db, projectId: string, number: string): Promise<string | null> {
  const [link] = await db
    .select({ id: trackerLinks.entityId })
    .from(trackerLinks)
    .where(
      and(
        eq(trackerLinks.projectId, projectId),
        eq(trackerLinks.entityType, 'pr'),
        eq(trackerLinks.externalNumber, number),
      ),
    );
  return link?.id ?? null;
}

/**
 * Reads the item's pull request and acts on it: merged by a person → done, closed → rejected, a review that requests
 * changes → replan (0051). The poll and the webhooks both call it (0052), so a late or repeated delivery is harmless:
 * the API is the source of truth and each step is idempotent. Returns whether the item moved.
 */
export async function syncPullRequest(
  ctx: AppContext,
  tracker: TrackerClient,
  w: WorkItemRow,
  numbers?: ReadonlyMap<string, string | null>,
): Promise<boolean> {
  if (!tracker.getPullRequest || w.state !== 'awaiting_approval') return false;
  const number = numbers ? numbers.get(w.id) : await prNumberOf(ctx.db, w.id);
  if (!number) return false;
  const pr = await tracker.getPullRequest(number).catch(() => null);
  if (!pr) return false;
  if (pr.state === 'open')
    return (await replanOnChangeRequests(ctx, tracker, w, pr)) || watchPullRequest(ctx, w, number, pr);
  // A merge the factory queued itself (auto-merge, earned autonomy) moves the item when it is sent; any other merge
  // seen while the item awaits approval is a person's.
  const own = await ctx.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(like(outbox.idempotencyKey, `${w.id}:pr:merge:%`))
    .limit(1);
  if (pr.state === 'merged' && own.length) return false;
  const r =
    pr.state === 'merged'
      ? await ctx.engine.workItem(
          w.id,
          { type: 'pr.merged', hasWriteAccess: true },
          { data: { by: 'person', actor: pr.mergedBy } },
        )
      : await ctx.engine.workItem(w.id, { type: 'pr.closed' }, { data: { by: 'person' } });
  return Boolean(r);
}

export type AutonomyVerdict = { merge: boolean; reason: string };

/**
 * Whether this item's PR may merge without a person under `policies.autonomy`: its kind is listed, its size is within
 * `max_size`, it carries no risk flag, the checker ran, and the last `earn_after` items of the kind that left
 * awaiting approval were approved by a person unchanged (approved or merged, not replanned or closed). Merges the
 * factory made itself neither earn nor spend the record.
 */
export async function earnedAutonomy(
  db: Db,
  item: Pick<WorkItemRow, 'id' | 'projectId' | 'kind' | 'size' | 'riskFlags' | 'triage'>,
  config: FactoryConfig,
): Promise<AutonomyVerdict> {
  const a = config.policies.autonomy;
  const no = (reason: string) => ({ merge: false, reason });
  if (!item.kind || !(a.kinds as string[]).includes(item.kind))
    return no(`${item.kind ?? 'unknown'} is not in policies.autonomy.kinds`);
  if (!config.policies.checker) return no('the checker is off');
  const size = item.size ?? (item.triage as { size?: string | null } | null)?.size ?? null;
  if (!size || SIZES.indexOf(size as (typeof SIZES)[number]) > SIZES.indexOf(a.max_size))
    return no(`size ${size ?? 'unknown'} is above ${a.max_size}`);
  const highRisk = (item.triage as { highRisk?: boolean } | null)?.highRisk;
  if (highRisk || item.riskFlags.length) return no('the item carries a risk flag');
  const record = await approvalRecord(db, item.projectId, item.kind, item.id, a.earn_after);
  const approved = record.filter((r) => r === 'approved').length;
  if (record.length < a.earn_after || approved < a.earn_after)
    return no(
      `${approved} of the last ${a.earn_after} ${item.kind} pull requests were approved unchanged (${record.join(', ') || 'none yet'})`,
    );
  return {
    merge: true,
    reason: `the last ${a.earn_after} ${item.kind} pull requests were approved unchanged, and this one is size ${size} with no risk flag`,
  };
}

/** How the newest `n` items of `kind` left awaiting approval, newest first: approved, changed or closed. */
export async function approvalRecord(
  db: Db,
  projectId: string,
  kind: string,
  exceptItem: string,
  n: number,
): Promise<Array<'approved' | 'changed' | 'closed'>> {
  const rows = await db.execute<{ to: string; event: string }>(sql`
    select e.data->>'to' as "to", e.data->>'event' as event
    from events e join work_items w on w.id = e.work_item_id
    where e.project_id = ${projectId} and e.type = 'work_item.state' and e.data->>'from' = 'awaiting_approval'
      and w.kind = ${kind} and w.id <> ${exceptItem} and coalesce(e.data->>'by', '') <> 'factory'
    order by e.id desc
    limit ${n}`);
  return rows.rows.map((r) =>
    r.to === 'done' ? 'approved' : r.event === 'pr.closed' || r.to === 'rejected' ? 'closed' : 'changed',
  );
}

/**
 * Docs/decisions/0051: a review that requests changes is a replan with the review as its note, from a person who may
 * command the factory, once per review (the review id is the command's source, so a later poll does not repeat it).
 * Returns whether one moved the item.
 */
export async function replanOnChangeRequests(
  ctx: AppContext,
  tracker: TrackerClient,
  item: WorkItemRow,
  pr: PullRequestState,
): Promise<boolean> {
  for (const r of pr.reviews.filter((x) => x.state === 'CHANGES_REQUESTED')) {
    const canCommand = await tracker.actorCanCommand(r.author).catch(() => false);
    const res = await applyCommand(ctx, {
      item,
      actor: r.author,
      sourceId: `review:${r.id}`,
      parsed: { ok: true, command: 'replan', args: [reviewNote(r)] },
      hasWriteAccess: canCommand,
      reply: true,
    });
    if (res.accepted) return true;
  }
  return false;
}

export function reviewNote(r: PullRequestState['reviews'][number]): string {
  const lines = (r.comments ?? []).map(
    (c) => `- ${c.path}${c.line === null ? '' : `:${c.line}`}: ${c.body.replace(/\s+/g, ' ').trim()}`,
  );
  return [`Review by @${r.author} requested changes on the pull request.`, r.body.trim(), ...lines]
    .filter(Boolean)
    .join('\n');
}
