// Section 11.3: the work item's pull request, as a draft while it is checked and ready once it passed.
import {
  and,
  appendEvent,
  asc,
  bindings,
  eq,
  findings,
  plans,
  tasks,
  withTx,
  type workItems,
} from '@factory/db';
import { marker, renderPrBody } from '@factory/trackers';
import type { Provider } from '@factory/trackers';
import { IntegrationDiverged } from '@factory/workspace';
import { earnedAutonomy } from '../autonomy';
import type { AppContext } from '../context';
import { loadProject } from '../context';
import { enqueueOutbox, linkRef, linkText } from '../outbox';
import { itemValue, valueText } from '../stage-value';
import { taskIssues } from '../sync';

type WorkItemRow = typeof workItems.$inferSelect;

/**
 * Pushes the integration branch and upserts its PR. With no GitHub binding the pushed branch is the deliverable
 * (docs/decisions/0007). Returns what markReady needs, or null when people's commits on the branch conflict with
 * the factory's (docs/decisions/0061): nothing is pushed and the item is escalated for a person.
 */
export async function publishPr(
  ctx: AppContext,
  item: WorkItemRow,
  opts: { draft: boolean; uncertain?: Array<{ id: string; text: string }> },
) {
  const { project, config } = await loadProject(ctx.db, item.projectId);
  const ws = await ctx.workspace(project);
  let branch: string;
  try {
    branch = await ws.pushIntegration(item.externalKey);
  } catch (err) {
    if (!(err instanceof IntegrationDiverged)) throw err;
    await ctx.engine.workItem(item.id, {
      type: 'stalled',
      reason: `Someone pushed commits to \`${err.branch}\` that conflict with the factory's work in ${err.conflicts
        .map((f) => `\`${f}\``)
        .join(
          ', ',
        )}, so the factory did not push over them. Its work is on \`${err.unmerged}\`: merge that into \`${
        err.branch
      }\`, resolve, push, then \`/factory approve\` to publish it.`,
    });
    ctx.notify();
    return null;
  }
  const provider = item.provider as Provider;
  const [plan] = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.workItemId, item.id), eq(plans.active, true)));
  const planTasks = plan
    ? await ctx.db.select().from(tasks).where(eq(tasks.planId, plan.id)).orderBy(asc(tasks.createdAt))
    : [];
  // The code host is GitHub when it is bound (section 7.4); a Linear issue gets the PR URL as a link.
  const [host] = await ctx.db
    .select({ id: bindings.id })
    .from(bindings)
    .where(and(eq(bindings.projectId, project.id), eq(bindings.provider, 'github')));
  const linked = await taskIssues(
    { db: ctx.db },
    planTasks.map((t) => t.id),
  );
  const taskRefs = [];
  for (const t of planTasks)
    taskRefs.push({
      title: `${t.key}: ${t.title}`,
      ref: linked.has(t.id)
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
    uncertain: opts.uncertain,
  });
  const pr = {
    op: 'pr.upsert' as const,
    head: branch,
    base: config.project.default_branch,
    title: `${item.externalKey}: ${item.title}`,
    body,
    issue: item.externalId,
    draft: opts.draft,
  };
  const head = (await ws.head(branch)).slice(0, 12);
  if (host) {
    await enqueueOutbox(ctx.db, {
      projectId: project.id,
      provider: 'github',
      op: pr,
      idempotencyKey: `${item.id}:pr:${opts.draft ? 'draft' : 'ready'}:${head}`,
      link: { entityType: 'pr', entityId: item.id },
    });
    if (provider === 'linear')
      await enqueueOutbox(ctx.db, {
        projectId: project.id,
        provider: 'linear',
        op: { ...pr, url: linkText('pr', item.id, 'url') },
        idempotencyKey: `${item.id}:pr:attach`,
      });
  } else if (opts.draft)
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      type: 'integration.pushed',
      data: { branch, head, pr: null },
    });
  return { project, config, plan, host: Boolean(host), head, title: pr.title };
}

/**
 * The work item passed its Check phase: the PR is marked ready and the item moves on (`pr.ready`). Docs/decisions/
 * 0024: merge without a person when the project allows it and the plan did not ask for one; 0029: nor when a
 * criterion was judged uncertain. Queued in the pr.ready transaction, after the ready PR (FIFO per target);
 * onSent moves the item to done.
 */
export async function markReady(
  ctx: AppContext,
  item: WorkItemRow,
  uncertain: Array<{ id: string; text: string }> = [],
): Promise<void> {
  const published = await publishPr(ctx, item, { draft: false, uncertain });
  if (!published) return;
  const { project, config, plan, host, head, title } = published;
  // Docs/decisions/0131: what each stage cost and changed, kept in the ledger when the factory's part is done.
  const value = await itemValue(ctx.db, item.id);
  await appendEvent(ctx.db, { projectId: project.id, workItemId: item.id, type: 'item.value', data: value });
  ctx.logger.info(
    {
      work_item: item.id,
      cost_usd: value.costUsd,
      agent_seconds: value.seconds,
      work_share: value.workShare,
    },
    `stage value\n${valueText(value)}`,
  );
  const needsPerson = (plan?.body as { needs_human_approval?: boolean } | undefined)?.needs_human_approval;
  const mayMerge = host && !needsPerson && uncertain.length === 0;
  // Docs/decisions/0050: without the project-wide auto_merge, a kind of work merges once it earned it.
  const earned = mayMerge && !config.policies.auto_merge ? await earnedAutonomy(ctx.db, item, config) : null;
  const autoMerge = mayMerge && (config.policies.auto_merge || earned?.merge === true);
  await withTx(ctx.database.pool, async (tx) => {
    if (earned)
      await appendEvent(tx.db, {
        projectId: project.id,
        workItemId: item.id,
        type: 'autonomy.checked',
        data: { ...earned },
      });
    if (earned?.merge)
      await enqueueOutbox(tx.db, {
        projectId: project.id,
        provider: item.provider as Provider,
        op: {
          op: 'comment.upsert',
          issue: item.externalId,
          body: `${marker('status', { item: item.externalKey, step: 'autonomy' })}\n**Factory** is merging this without a person: ${earned.reason} (\`policies.autonomy\`). Take \`${item.kind}\` out of \`policies.autonomy.kinds\` to review every one again.`,
        },
        idempotencyKey: `${item.id}:autonomy:${head}`,
      });
    if (autoMerge)
      await enqueueOutbox(tx.db, {
        projectId: project.id,
        provider: 'github',
        op: { op: 'pr.merge', pr: linkRef('pr', item.id, 'external_number'), title },
        idempotencyKey: `${item.id}:pr:merge:${head}`,
        link: { entityType: 'work_item', entityId: item.id },
      });
    await ctx.engine.workItem(item.id, { type: 'pr.ready' }, { tx });
  });
}
