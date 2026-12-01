// Docs/decisions/0069: a settled work item leaves nothing behind on the host. Every run's scratch folder goes; a done
// item also has its pull request made sure of, and its worktrees and local branches removed, with the clone moved to
// the default branch, which holds the merged work.
import { existsSync } from 'node:fs';
import { and, appendEvent, bindings, eq, like, ne, outbox, runs, workItems } from '@factory/db';
import { runPaths } from '@factory/harness';
import { removeDir } from '@factory/workspace';
import { prNumberOf } from '../autonomy';
import type { AppContext } from '../context';
import { loadProject } from '../context';
import { reviveOutbox } from '../outbox';
import { publishPr } from './pr';

export type TidyData = { workItemId: string };

const SETTLED = ['done', 'rejected', 'cancelled', 'failed'];

/** What happened to the item's pull request when it was done. */
export type PrCheck = 'exists' | 'queued' | 'revived' | 'published' | 'not_needed' | 'no_host' | 'skipped';

/**
 * A done item's work reaches its people as a pull request. Its PR exists, or its write is on the way; a write that
 * failed for good gets another round, and an item that never had one queued (it was approved before its PR was
 * written) has it published now. An answered question has none, and without a GitHub binding the pushed branch is
 * the deliverable (docs/decisions/0007).
 */
export async function ensurePullRequest(
  ctx: AppContext,
  item: typeof workItems.$inferSelect,
): Promise<PrCheck> {
  if (item.kind === 'question') return 'not_needed';
  if (await prNumberOf(ctx.db, item.id)) return 'exists';
  const [host] = await ctx.db
    .select({ id: bindings.id })
    .from(bindings)
    .where(and(eq(bindings.projectId, item.projectId), eq(bindings.provider, 'github')));
  if (!host) return 'no_host';
  const writes = await ctx.db
    .select({ id: outbox.id, status: outbox.status })
    .from(outbox)
    .where(
      and(
        eq(outbox.projectId, item.projectId),
        eq(outbox.op, 'pr.upsert'),
        like(outbox.idempotencyKey, `${item.id}:pr:%`),
      ),
    );
  const dead = writes.filter((w) => w.status === 'dead');
  for (const w of dead) await reviveOutbox(ctx.db, { projectId: item.projectId, id: w.id });
  if (dead.length) return 'revived';
  if (writes.some((w) => w.status === 'pending' || w.status === 'failed' || w.status === 'sent'))
    return 'queued';
  if (writes.some((w) => w.status === 'skipped')) return 'skipped';
  const published = await publishPr(ctx, item, { draft: false });
  return published ? 'published' : 'queued';
}

export async function tidyJob(ctx: AppContext, data: TidyData): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || !SETTLED.includes(item.state)) return;
  const { project } = await loadProject(ctx.db, item.projectId);
  const log = ctx.logger.child({ project: project.slug, work_item: item.id, job: 'tidy' });

  // Every run's temporary files; the harness removes them when a run ends, unless a file was still locked then.
  const itemRuns = await ctx.db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.workItemId, item.id), ne(runs.status, 'running')));
  let scratch = 0;
  for (const r of itemRuns) {
    const dir = runPaths(ctx.env.FACTORY_HOME, r.id, project.slug).scratchDir;
    if (!existsSync(dir)) continue;
    try {
      removeDir(dir);
      scratch++;
    } catch (err) {
      log.warn({ err: String(err), dir }, 'scratch folder not removed');
    }
  }

  // A rejected or cancelled item may be reopened, and its branch may hold work never pushed: the nightly cleanup
  // removes its worktrees after a week (maintenance.cleanup).
  if (item.state !== 'done') {
    if (scratch)
      await appendEvent(ctx.db, {
        projectId: project.id,
        workItemId: item.id,
        type: 'workspace.tidied',
        data: { state: item.state, scratch, worktrees: false, branches: [], pr: null },
      });
    return;
  }

  const pr = await ensurePullRequest(ctx, item);
  const ws = await ctx.workspace(project);
  const tidied = await ws.tidyWorkItem(item.externalKey);
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    type: 'workspace.tidied',
    data: { state: item.state, scratch, worktrees: tidied.worktrees, branches: tidied.branches, pr },
  });
  log.info({ scratch, ...tidied, pr }, 'work item tidied');
}
