import { join } from 'node:path';
import { runChecks } from '@factory/checks';
import { and, appendEvent, asc, eq, plans, sql, tasks, withTx, workItems } from '@factory/db';
import { marker } from '@factory/trackers';
import type { Provider } from '@factory/trackers';
import { integrationBranch } from '@factory/workspace';
import { checkCacheFor } from '../check-cache';
import { type AppContext, configOf, loadProject } from '../context';
import { latestRun } from '../effects';
import { requestKill } from '../leases';
import { enqueueOutbox, linkRef, linkText } from '../outbox';
import { projectPath } from '../project-dir';
import { openInternalIssue } from '../schedules';
import { dailyCapReached, limitText } from '../spend';
import { checkerOn, placeFailedChecks } from './checker';
import { markReady, publishPr } from './pr';
import { checkEnv, headCommit } from './work';

/**
 * Section 11.3: when every task is accepted, run the full checks on the integration branch, push it,
 * open a draft PR, and mark it ready when the checks pass. Docs/decisions/0029: with the checker on, passing checks
 * start the checker, and failing ones are placed by bisect.
 */
export async function integrateJob(ctx: AppContext, data: { workItemId: string }): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || item.state !== 'accepting') return;
  if (item.kind === 'question') return postAnswer(ctx, item);
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const ws = await ctx.workspace(project);
  const checkout = await ws.integrationCheckout(item.externalKey);
  const results = await runChecks({
    cwd: checkout,
    baseRef: `origin/${config.project.default_branch}`,
    config: { ...config.checks, custom: config.checks.custom },
    allowedPaths: [],
    forbiddenPaths: config.policies.forbidden_paths,
    logDir: projectPath(ctx, project, 'runs', `integrate-${item.id}`),
    // Docs/decisions/0074: a tree a task's checks already passed on (a one-task plan) is not checked again.
    cache: checkCacheFor(ctx.db, project.id),
    env: checkEnv(config),
  });
  const failed = results.filter((r) => !r.ok && r.required);
  // Docs/decisions/0066: the commit the checks ran on, so the checker knows they passed on what it checks.
  const head = await headCommit(checkout);
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    type: 'integration.checked',
    data: {
      ok: failed.length === 0,
      head,
      checks: results.map((r) => ({ name: r.name, ok: r.ok, summary: r.summary })),
    },
  });

  if (!(await publishPr(ctx, item, { draft: true }))) return;
  const on = checkerOn(item, project);
  // Docs/decisions/0029: a failed check is placed on the task merge that broke it, then rules C2–C4 decide.
  if (failed.length && on && (await placeFailedChecks(ctx, item, ws, checkout, failed))) return;
  if (failed.length && !on) {
    const reason = `Full checks failed on ${integrationBranch(item.externalKey)}: ${failed.map((f) => f.summary).join('; ')}`;
    await ctx.engine.workItem(item.id, { type: 'integration.failed', reason });
  } else if (on) await ctx.engine.workItem(item.id, { type: 'integration.passed' });
  else await markReady(ctx, item);
  ctx.notify();
}

export { linkRef, linkText };

/** Question playbook (docs/decisions/0005): the accepted reports' summaries are the answer; no branch or PR. */
async function postAnswer(ctx: AppContext, item: typeof workItems.$inferSelect): Promise<void> {
  const [plan] = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
  const accepted = plan
    ? await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.planId, plan.id), eq(tasks.state, 'accepted')))
        .orderBy(asc(tasks.createdAt))
    : [];
  const parts: string[] = [];
  for (const t of accepted) {
    const r = await latestRun(ctx, t.id);
    const report = r?.output as { summary?: string; open_questions?: string[] } | null;
    if (report?.summary) parts.push(report.summary);
  }
  const body = [
    marker('status', { item: item.externalKey, step: 'answer' }),
    '**Factory answer**',
    '',
    parts.join('\n\n') || '(no answer was produced)',
    '',
    'Reply on this issue if something is missing; the factory will pick it up again.',
  ].join('\n');
  await withTx(ctx.database.pool, async (tx) => {
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: { op: 'comment.upsert', issue: item.externalId, body },
      idempotencyKey: `${item.id}:comment:answer:${plan?.version ?? 0}`,
    });
    await ctx.engine.workItem(item.id, { type: 'answer.posted' }, { tx });
  });
  ctx.notify();
}

/**
 * Section 6.4 scheduler tick: promote pending tasks, then start ready tasks while harness slots and the
 * per-item parallel limit allow. Risk-flagged items first, then oldest.
 */
export async function tickJob(ctx: AppContext): Promise<void> {
  const active = await ctx.db.execute<{ plan_id: string }>(sql`
    select p.id as plan_id from plans p join work_items w on w.id = p.work_item_id
    where p.active and w.state = 'in_progress'`);
  for (const r of active.rows) await ctx.engine.promoteReady(r.plan_id);

  const ready = await ctx.db.execute<{
    id: string;
    harness: 'claude_code' | 'codex';
    work_item_id: string;
    project_id: string;
  }>(sql`
    select t.id, t.harness, t.work_item_id, w.project_id from tasks t
    join work_items w on w.id = t.work_item_id
    join plans p on p.id = t.plan_id and p.active
    where t.state = 'ready' and w.state = 'in_progress'
    order by (cardinality(w.risk_flags) > 0) desc, w.created_at, t.created_at`);
  if (!ready.rows.length) return;

  const busy = await ctx.db.execute<{ harness: string; n: number }>(sql`
    select harness, count(*)::int as n from tasks where state = 'running' group by harness`);
  // Docs/decisions/0077: the slots hold every agent run on the harness, the supervisor's and checker's too.
  const running: Record<string, number> = Object.fromEntries(
    busy.rows.map((r) => [r.harness, r.n + ctx.runs.controlRuns(r.harness as 'claude_code' | 'codex')]),
  );
  for (const h of ['claude_code', 'codex'] as const) running[h] ??= ctx.runs.controlRuns(h);
  const perItem = await ctx.db.execute<{ work_item_id: string; n: number }>(sql`
    select work_item_id, count(*)::int as n from tasks where state in ('running', 'checking', 'deciding') group by work_item_id`);
  const itemActive: Record<string, number> = Object.fromEntries(
    perItem.rows.map((r) => [r.work_item_id, r.n]),
  );
  const projectCache = new Map<string, Awaited<ReturnType<typeof loadProject>> & { capReached: boolean }>();

  for (const t of ready.rows) {
    let p = projectCache.get(t.project_id);
    if (!p) {
      const loaded = await loadProject(ctx.db, t.project_id);
      const capReached = await dailyCapReached(ctx.db, t.project_id, loaded.config);
      p = { ...loaded, capReached };
      projectCache.set(t.project_id, p);
      if (capReached) {
        // Section 7.4: budget alerts are internal work, filed once per project day.
        const day = new Intl.DateTimeFormat('en-CA', { timeZone: loaded.config.project.timezone }).format(
          new Date(),
        );
        await openInternalIssue(
          ctx,
          { db: ctx.db },
          {
            projectId: t.project_id,
            config: loaded.config,
            key: `daily-cap:${day}`,
            title: `Daily budget reached for ${loaded.project.name} (${day})`,
            body: `Spend today reached the daily cap of ${limitText(loaded.config.budgets.daily_usd)}. Ready tasks wait until tomorrow, or raise \`budgets.daily_usd\` in Settings.`,
          },
        );
      }
    }
    if (p.capReached) continue;
    const slots = p.config.harnesses[t.harness].slots;
    if ((running[t.harness] ?? 0) >= slots) continue;
    if ((itemActive[t.work_item_id] ?? 0) >= p.config.policies.max_parallel_tasks) continue;
    if (!ctx.harnessAvailable(t.harness, p.config)) continue;
    const moved = await ctx.engine.task(t.id, { type: 'slot.acquired' });
    if (moved) {
      running[t.harness] = (running[t.harness] ?? 0) + 1;
      itemActive[t.work_item_id] = (itemActive[t.work_item_id] ?? 0) + 1;
    }
  }
  ctx.notify();
}

export async function killJob(
  ctx: AppContext,
  data: { workItemId?: string; taskId?: string },
): Promise<void> {
  // Docs/decisions/0085: marked in the database, so the process that holds each run aborts it on its next renewal.
  const marked = await requestKill(ctx.db, data);
  const n = ctx.runs.kill(data);
  ctx.logger.info({ ...data, killed: n, marked }, 'kill');
}

export { configOf };
