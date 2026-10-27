import { join } from 'node:path';
import { runChecks } from '@factory/checks';
import {
  and,
  appendEvent,
  asc,
  bindings,
  eq,
  findings,
  plans,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import { marker, renderPrBody } from '@factory/trackers';
import type { Provider } from '@factory/trackers';
import { integrationBranch } from '@factory/workspace';
import { type AppContext, configOf, loadProject } from '../context';
import { latestRun } from '../effects';
import { enqueueOutbox, linkRef, linkText } from '../outbox';
import { openInternalIssue } from '../schedules';
import { spendToday } from '../spend';
import { hasTaskIssue } from '../sync';

/**
 * Section 11.3: when every task is accepted, run the full checks on the integration branch, push it,
 * open a draft PR, and mark it ready when the checks pass.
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
    config: { ...config.checks, max_diff_lines: Number.MAX_SAFE_INTEGER, custom: config.checks.custom },
    allowedPaths: [],
    forbiddenPaths: config.policies.forbidden_paths,
    logDir: join(ctx.env.FACTORY_HOME, 'artifacts', `integrate-${item.id}`),
  });
  const failed = results.filter((r) => !r.ok && r.required);
  await appendEvent(ctx.db, {
    projectId: project.id,
    workItemId: item.id,
    type: 'integration.checked',
    data: {
      ok: failed.length === 0,
      checks: results.map((r) => ({ name: r.name, ok: r.ok, summary: r.summary })),
    },
  });

  const branch = await ws.pushIntegration(item.externalKey);
  const provider = item.provider as Provider;
  const [plan] = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
  const planTasks = plan
    ? await ctx.db.select().from(tasks).where(eq(tasks.planId, plan.id)).orderBy(asc(tasks.createdAt))
    : [];
  // The code host is GitHub when it is bound (section 7.4); a Linear issue gets the PR URL as a link. With no
  // GitHub binding the pushed integration branch is the deliverable (docs/decisions/0007).
  const [host] = await ctx.db
    .select({ id: bindings.id })
    .from(bindings)
    .where(and(eq(bindings.projectId, project.id), eq(bindings.provider, 'github')));
  const taskRefs = [];
  for (const t of planTasks)
    taskRefs.push({
      title: `${t.key}: ${t.title}`,
      ref: (await hasTaskIssue({ db: ctx.db }, t.id))
        ? provider === 'github'
          ? `#${linkText('task', t.id, 'external_number')}`
          : linkText('task', t.id, 'external_number')
        : null,
    });
  const minorFindings = await ctx.db
    .select({ title: findings.title, file: findings.file, line: findings.line })
    .from(findings)
    .where(and(eq(findings.workItemId, item.id), eq(findings.severity, 'minor')))
    .orderBy(asc(findings.createdAt));
  const body = renderPrBody({
    issueRef: provider === 'github' ? `#${item.externalId}` : item.url,
    summary: (plan?.body as { summary?: string } | undefined)?.summary ?? item.title,
    tasks: taskRefs,
    minorFindings,
  });
  const pr = {
    op: 'pr.upsert' as const,
    head: branch,
    base: config.project.default_branch,
    title: `${item.externalKey}: ${item.title}`,
    body,
    issue: item.externalId,
  };
  const link = { entityType: 'pr', entityId: item.id };
  const head = (await ws.head(branch)).slice(0, 12);
  const sendPr = async (draft: boolean) => {
    if (!host) return;
    await enqueueOutbox(ctx.db, {
      projectId: project.id,
      provider: 'github',
      op: { ...pr, draft },
      idempotencyKey: `${item.id}:pr:${draft ? 'draft' : 'ready'}:${head}`,
      link,
    });
    if (provider === 'linear')
      await enqueueOutbox(ctx.db, {
        projectId: project.id,
        provider: 'linear',
        op: { ...pr, draft, url: linkText('pr', item.id, 'url') },
        idempotencyKey: `${item.id}:pr:attach`,
      });
  };
  await sendPr(true);
  if (!host)
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      type: 'integration.pushed',
      data: { branch, head, pr: null },
    });

  if (failed.length) {
    const reason = `Full checks failed on ${integrationBranch(item.externalKey)}: ${failed.map((f) => f.summary).join('; ')}`;
    await ctx.engine.workItem(item.id, { type: 'integration.failed', reason });
  } else {
    await sendPr(false);
    // Docs/decisions/0024: merge without a person when the project allows it and the plan did not ask for one.
    // Queued in the pr.ready transaction, after the ready PR (FIFO per target); onSent moves the item to done.
    const needsPerson = (plan?.body as { needs_human_approval?: boolean } | undefined)?.needs_human_approval;
    const autoMerge = Boolean(host) && config.policies.auto_merge && !needsPerson;
    await withTx(ctx.database.pool, async (tx) => {
      if (autoMerge)
        await enqueueOutbox(tx.db, {
          projectId: project.id,
          provider: 'github',
          op: { op: 'pr.merge', pr: linkRef('pr', item.id, 'external_number'), title: pr.title },
          idempotencyKey: `${item.id}:pr:merge:${head}`,
          link: { entityType: 'work_item', entityId: item.id },
        });
      await ctx.engine.workItem(item.id, { type: 'pr.ready' }, { tx });
    });
  }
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
  const running: Record<string, number> = Object.fromEntries(busy.rows.map((r) => [r.harness, r.n]));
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
      const capReached =
        (await spendToday(ctx.db, t.project_id, loaded.config.project.timezone)) >=
        loaded.config.budgets.daily_usd;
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
            body: `Spend today reached the daily cap of $${loaded.config.budgets.daily_usd.toFixed(2)}. Ready tasks wait until tomorrow, or raise \`budgets.daily_usd\` in Settings.`,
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
  const n = ctx.runs.kill(data);
  ctx.logger.info({ ...data, killed: n }, 'kill');
}

export { configOf };
