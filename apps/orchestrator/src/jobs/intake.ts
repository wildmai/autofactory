import { type Plan, type WorkReport, getSchema, validate } from '@factory/contracts';
import {
  events,
  and,
  appendEvent,
  bindings,
  desc,
  eq,
  inboundEvents,
  newId,
  outbox,
  plans,
  roleVersions,
  roles,
  sql,
  tasks,
  trackerLinks,
  withTx,
  workItems,
} from '@factory/db';
import { TERMINAL_WORK_STATES, capBriefing, validatePlan, widenNeededPaths } from '@factory/engine';
import { parseRoleSpec } from '@factory/registry';
import {
  GithubClient,
  type NormalizedComment,
  type NormalizedIssue,
  type Provider,
  evaluateTrigger,
  forgetIssue,
  isBotLogin,
  isFactoryComment,
  isFactoryLabel,
  marker,
  renderEscalation,
  renderPickedUp,
} from '@factory/trackers';
import { itemForPr, pollPullRequests, prNumberOf, syncPullRequest } from '../autonomy';
import { CHANNEL_LABEL } from '../channels/channel';
import { botLoginOf, claimIssue, recordClaim } from '../claims';
import {
  type AppContext,
  type BindingRow,
  type configOf,
  loadProject,
  playbookFor,
  roleUnavailable,
  smallIssue,
} from '../context';
import { channelRequest, requestPickedUp } from '../conversation';
import { duplicateCandidates, matchDuplicate } from '../duplicates';
import { enqueueOutbox, hash, reviveOutbox } from '../outbox';
import { preferencesBriefing } from '../preferences';
import { resumeStalled } from '../resume';
import { sandboxCheck } from '../sandbox';
import { SCHEDULED_LABEL, readScheduledMarker } from '../schedules';
import { overBudget, quotaUsedUp, spentSince } from '../spend';
import { RUN_PROFILES, runRole } from '../strategies/role-run';
import { issueSection } from '../strategies/supervisor';
import { TrackerSync } from '../sync';
import { isUsageLimited } from '../usage-limit';
import { contractReplanErrors } from './contract-alignment';
import { roleQuotaUsd } from './work';

/** Payload stored in inbound_events by the reconcile poll; webhooks store the provider's raw body. */
export type PolledPayload = {
  source: 'poll';
  bindingId: string;
  issue?: NormalizedIssue;
  comment?: NormalizedComment;
  /** Docs/decisions/0052: the comment is on this pull request of the factory's, not on an issue. */
  pr?: string;
};

type GithubWebhookComment = {
  id: number;
  body: string;
  user: { login: string; type?: string };
  created_at: string;
};
const webhookComment = (c: GithubWebhookComment, issue: string): NormalizedComment => ({
  id: String(c.id),
  issue,
  author: c.user.login,
  authorIsBot: c.user.type === 'Bot' || isBotLogin(c.user.login) || isFactoryComment(c.body),
  body: c.body,
  createdAt: c.created_at,
});

export function fromGithubWebhook(
  eventType: string,
  body: Record<string, unknown>,
): { issue?: NormalizedIssue; comment?: NormalizedComment; pr?: string; repo: string | null } {
  const repo = (body.repository as { full_name?: string } | undefined)?.full_name ?? null;
  // Docs/decisions/0052: a pull request changed (merged, closed, reviewed): the item behind it is synced.
  if (eventType === 'pull_request' || eventType === 'pull_request_review') {
    const n = (body.pull_request as { number?: number } | undefined)?.number;
    return n ? { repo, pr: String(n) } : { repo };
  }
  const raw = body.issue as (Parameters<typeof GithubClient.normalize>[0] & { number: number }) | undefined;
  if (!raw) return { repo };
  const comment =
    eventType === 'issue_comment' && body.comment
      ? webhookComment(body.comment as GithubWebhookComment, String(raw.number))
      : undefined;
  // A comment in a pull request's conversation belongs to the work item of that PR (0052).
  if ((raw as { pull_request?: unknown }).pull_request)
    return comment ? { repo, pr: String(raw.number), comment } : { repo };
  const issue = GithubClient.normalize(raw, `https://github.com/${repo}`);
  return comment ? { repo, issue, comment } : { repo, issue };
}

/** Linear webhook body: `{ type: 'Issue' | 'Comment', action, data }`. */
export function fromLinearWebhook(
  body: Record<string, unknown>,
): { issueId: string; commentId: string | null } | null {
  const data = (body.data ?? {}) as { id?: string; issueId?: string; issue?: { id?: string } };
  if (body.type === 'Issue' && data.id) return { issueId: data.id, commentId: null };
  const issueId = data.issueId ?? data.issue?.id;
  if (body.type === 'Comment' && data.id && issueId) return { issueId, commentId: data.id };
  return null;
}

async function bindingForRepo(ctx: AppContext, repo: string | null): Promise<BindingRow | null> {
  if (!repo) return null;
  const all = await ctx.db.select().from(bindings).where(eq(bindings.provider, 'github'));
  return (
    all.find((b) => {
      const r = b.externalRef as { owner: string; repo: string };
      return `${r.owner}/${r.repo}`.toLowerCase() === repo.toLowerCase();
    }) ?? null
  );
}

export async function intakeJob(ctx: AppContext, data: { inboundEventId: string }): Promise<void> {
  const [ev] = await ctx.db.select().from(inboundEvents).where(eq(inboundEvents.id, data.inboundEventId));
  if (!ev || ev.processedAt) return;
  const done = (error: string | null) =>
    ctx.db.update(inboundEvents).set({ processedAt: new Date(), error }).where(eq(inboundEvents.id, ev.id));

  let binding: BindingRow | null = null;
  let issue: NormalizedIssue | undefined;
  let comment: NormalizedComment | undefined;
  let pr: string | undefined;
  const payload = ev.payload as (
    | PolledPayload
    | { source: 'linear-webhook'; bindingId: string; body: unknown }
  ) &
    Record<string, unknown>;
  if (payload.source === 'poll') {
    binding = (await ctx.db.select().from(bindings).where(eq(bindings.id, payload.bindingId)))[0] ?? null;
    issue = payload.issue;
    comment = payload.comment;
    pr = payload.pr;
  } else if (ev.provider === 'github') {
    const parsed = fromGithubWebhook(ev.eventType, payload);
    binding = await bindingForRepo(ctx, parsed.repo);
    issue = parsed.issue;
    comment = parsed.comment;
    pr = parsed.pr;
  } else if (payload.source === 'linear-webhook') {
    binding =
      (
        await ctx.db
          .select()
          .from(bindings)
          .where(eq(bindings.id, String(payload.bindingId)))
      )[0] ?? null;
  }
  if (!binding) return void (await done('no binding for this event'));
  const { project, config } = await loadProject(ctx.db, binding.projectId);
  const tracker = await ctx.trackers.forBinding(binding);
  // Docs/decisions/0075: an event says the issue changed; the next read of it goes to the tracker.
  for (const ref of [issue?.externalId, comment?.issue, pr]) if (ref) forgetIssue(tracker, ref);
  if (payload.source === 'linear-webhook') {
    // The webhook only says what changed; the issue and its comments are read back through GraphQL.
    const parsed = fromLinearWebhook(payload.body as Record<string, unknown>);
    if (!parsed) return void (await done('not an issue or comment event'));
    forgetIssue(tracker, parsed.issueId);
    issue = await tracker.getIssue(parsed.issueId);
    if (parsed.commentId) {
      comment = issue.comments.find((c) => c.id === parsed.commentId);
      if (!comment) return void (await done('comment not found'));
    }
  }

  if (pr) {
    const itemId = await itemForPr(ctx.db, project.id, pr);
    if (!itemId) return void (await done('a pull request the factory does not track'));
    if (comment) await ctx.handleComment(itemId, comment, tracker);
    else {
      const [w] = await ctx.db.select().from(workItems).where(eq(workItems.id, itemId));
      if (w) await syncPullRequest(ctx, tracker, w);
    }
    ctx.notify();
    return void (await done(null));
  }
  if (comment && !issue) issue = await tracker.getIssue(comment.issue);
  if (!issue) return void (await done('not an issue event'));

  const [existing] = await ctx.db
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.projectId, project.id),
        eq(workItems.provider, binding.provider),
        eq(workItems.externalId, issue.externalId),
      ),
    );

  if (existing) {
    // People own title, body and non-factory labels; refresh them for the next briefing (section 7.6).
    await ctx.db
      .update(workItems)
      .set({ title: issue.title, body: issue.body, labels: issue.labels })
      .where(eq(workItems.id, existing.id));
    if (issue.state === 'closed') await ctx.engine.workItem(existing.id, { type: 'issue.closed' });
    else if (!comment) await revertFactoryLabels(ctx, existing, issue);
    if (comment) await ctx.handleComment(existing.id, comment, tracker);
    ctx.notify();
    return void (await done(null));
  }
  // A task's sub-issue: closing it by hand stops that task and escalates the work item (7.6).
  const [taskLink] = await ctx.db
    .select()
    .from(trackerLinks)
    .where(
      and(
        eq(trackerLinks.projectId, project.id),
        eq(trackerLinks.provider, binding.provider),
        eq(trackerLinks.entityType, 'task'),
        eq(trackerLinks.externalId, issue.externalId),
      ),
    );
  if (taskLink) {
    if (issue.state === 'closed' && !comment) await subIssueClosed(ctx, taskLink.entityId);
    return void (await done(null));
  }
  if (comment) return void (await done('comment on an untracked issue'));

  const botLogin = await botLoginOf(tracker);
  // A scheduled job's issue, opened by the factory itself (section 15): trusted only when the bot wrote it.
  const scheduled =
    issue.author === botLogin && issue.labels.includes(SCHEDULED_LABEL)
      ? readScheduledMarker(issue.body)
      : null;
  // Docs/decisions/0054, 0058: an issue the factory opened for a person's request on a channel, likewise.
  const requested = issue.author === botLogin ? channelRequest(issue.body) : null;
  if (config.policies.intake_paused && !scheduled) return void (await done('intake paused'));
  const decision = scheduled
    ? { accepted: true as const, reason: 'scheduled' }
    : requested && issue.state === 'open'
      ? { accepted: true as const, reason: `requested on ${CHANNEL_LABEL[requested.channel]}` }
      : evaluateTrigger(issue, config.triggers, {
          botLogin,
          authorHasWriteAccess: config.triggers.require_write_access
            ? await tracker.actorCanCommand(issue.author)
            : true,
        });
  if (!decision.accepted) {
    ctx.logger.info(
      { project: project.slug, issue: issue.externalKey, reason: decision.reason },
      'intake ignored',
    );
    return void (await done(`ignored: ${decision.reason}`));
  }
  // Docs/decisions/0033: another factory watching the same repository may have it already.
  // The picked-up comment is the claim; the outbox edits it in place from here on (status_comment link).
  const ownership = await claimIssue(ctx, tracker, issue, {
    strangers: true,
    body: (me) => renderPickedUp({ externalKey: issue.externalKey, claim: me }),
  });
  if (ownership.owner === 'other') {
    ctx.logger.info(
      { project: project.slug, issue: issue.externalKey, reason: ownership.reason },
      'intake left to another factory',
    );
    return void (await done(`ignored: ${ownership.reason}`));
  }

  const id = newId();
  const inserted = await ctx.db
    .insert(workItems)
    .values({
      id,
      projectId: project.id,
      provider: binding.provider,
      externalId: issue.externalId,
      externalKey: issue.externalKey,
      url: issue.url,
      title: issue.title,
      body: issue.body,
      author: issue.author,
      labels: issue.labels,
      budgetUsd:
        config.budgets.per_work_item_usd === null ? null : config.budgets.per_work_item_usd.toFixed(4),
      ...(scheduled ? { kind: 'scheduled' as const, triage: { playbook: scheduled.playbook } } : {}),
    })
    .onConflictDoNothing()
    .returning({ id: workItems.id });
  if (inserted.length) {
    await recordClaim(ctx, { id, projectId: project.id, externalKey: issue.externalKey }, ownership);
    await ctx.db
      .insert(trackerLinks)
      .values({
        id: newId(),
        projectId: project.id,
        provider: binding.provider,
        entityType: 'status_comment',
        entityId: id,
        externalId: ownership.claim.commentId,
      })
      .onConflictDoNothing();
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: id,
      type: 'work_item.created',
      data: {
        key: issue.externalKey,
        title: issue.title,
        ...(scheduled ? { schedule: scheduled.scheduleId } : {}),
      },
    });
    if (requested)
      await requestPickedUp(
        ctx,
        { id, projectId: project.id, externalKey: issue.externalKey, url: issue.url },
        requested,
      );
    await ctx.engine.workItem(id, { type: 'intake.accepted' });
  }
  await done(null);
  ctx.notify();
}

/**
 * Section 7.6: labels starting with `factory:` belong to the factory. A person's edit is reverted with a
 * comment that names the command to use instead. Skipped while our own label write is still queued.
 */
async function revertFactoryLabels(
  ctx: AppContext,
  item: typeof workItems.$inferSelect,
  issue: NormalizedIssue,
): Promise<void> {
  // A settled item no longer owns the issue's labels: another factory may work it now (docs/decisions/0033).
  if (TERMINAL_WORK_STATES.has(item.state)) return;
  const { config } = await loadProject(ctx.db, item.projectId);
  if (!config.sync.mirror_status) return;
  const expected = TrackerSync.workItemLabels(item).sort();
  const actual = issue.labels.filter(isFactoryLabel).sort();
  if (expected.join(',') === actual.join(',')) return;
  if (await TrackerSync.labelsOurs({ db: ctx.db }, item, actual)) return;
  const stamp = hash(`${actual.join(',')}@${issue.updatedAt}`);
  const provider = item.provider as Provider;
  await withTx(ctx.database.pool, async (tx) => {
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider,
      op: { op: 'issue.labels.set', issue: item.externalId, labels: expected },
      idempotencyKey: `${item.id}:labels:revert:${stamp}`,
    });
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider,
      op: {
        op: 'comment.upsert',
        issue: item.externalId,
        body: `${marker('status', { item: item.externalKey, step: `labels-${stamp}` })}\n**Factory** put its labels back (${expected.map((l) => `\`${l}\``).join(', ') || 'none'}). Labels starting with \`factory:\` are managed by the factory; steer with \`/factory type <kind>\`, \`/factory pause\` or \`/factory stop\` instead.`,
      },
      idempotencyKey: `${item.id}:comment:labels-revert:${stamp}`,
    });
    await appendEvent(tx.db, {
      projectId: item.projectId,
      workItemId: item.id,
      type: 'ownership.reverted',
      data: { field: 'labels', found: actual, restored: expected },
    });
  });
}

/** A task's sub-issue closed by a person: treated as `/factory stop` for that task, which escalates the item. */
async function subIssueClosed(ctx: AppContext, taskId: string): Promise<void> {
  const [task] = await ctx.db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task || ['accepted', 'failed', 'superseded', 'cancelled'].includes(task.state)) return;
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, task.workItemId));
  if (!item) return;
  const reason = `Sub-issue for ${task.key} was closed by hand; the task was stopped.`;
  await withTx(ctx.database.pool, async (tx) => {
    const moved = await ctx.engine.task(
      task.id,
      { type: 'cancel' },
      { tx, data: { reason: 'sub-issue closed by hand' } },
    );
    if (!moved) return;
    await ctx.engine.workItem(task.workItemId, { type: 'task.escalated', reason }, { tx });
    await enqueueOutbox(tx.db, {
      projectId: item.projectId,
      provider: item.provider as Provider,
      op: {
        op: 'comment.upsert',
        issue: item.externalId,
        body: renderEscalation({
          externalKey: item.externalKey,
          reason,
          questions: [],
          stepId: `closed-${task.id}`,
        }),
      },
      idempotencyKey: `${item.id}:comment:subissue-closed:${task.id}`,
    });
  });
  ctx.notify();
}

/** Every 5 minutes per binding (section 7.3): catch issues and comments that webhooks missed. */
export async function reconcileJob(ctx: AppContext, data: { bindingId: string }): Promise<void> {
  const [binding] = await ctx.db.select().from(bindings).where(eq(bindings.id, data.bindingId));
  if (!binding || binding.status !== 'verified') return;
  const tracker = await ctx.trackers.forBinding(binding);
  const [last] = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.projectId, binding.projectId), eq(events.type, 'reconcile.cursor')))
    .orderBy(desc(events.id))
    .limit(1);
  const cursors =
    (last?.data as { binding: string; issues: string; comments: string } | undefined)?.binding === binding.id
      ? (last!.data as { issues: string; comments: string; polled?: string })
      : await latestCursor(ctx, binding);

  const { issues, cursor } = await tracker.listIssuesUpdatedSince(cursors.issues);
  // What this poll read of each issue, for the resume pass (docs/decisions/0033).
  const seen = new Map(issues.map((i) => [i.externalId, i]));
  let ingested = 0;
  for (const issue of issues)
    ingested += await ingest(
      ctx,
      binding,
      `poll:${binding.id}:issue:${issue.externalId}:${issue.updatedAt}`,
      'issue.polled',
      { source: 'poll', bindingId: binding.id, issue },
    );

  let commentCursor = cursors.comments;
  const tracked = await ctx.db
    .select()
    .from(workItems)
    .where(and(eq(workItems.projectId, binding.projectId), eq(workItems.provider, binding.provider)));
  const open = tracked.filter((w) => !['done', 'rejected', 'cancelled', 'failed'].includes(w.state));
  // The listing only covers open, labelled issues: re-read tracked items and the sub-issues of unfinished
  // tasks, so label edits and hand closes are seen without webhooks (7.6). Deduplicated by updatedAt.
  const listed = new Set(issues.map((i) => i.externalId));
  const subIssues = await ctx.db.execute<{ external_id: string }>(sql`
    select l.external_id from tracker_links l join tasks t on t.id = l.entity_id
    where l.project_id = ${binding.projectId} and l.provider = ${binding.provider} and l.entity_type = 'task'
      and t.state not in ('accepted', 'failed', 'superseded', 'cancelled')`);
  const refs = [...open.map((w) => w.externalId), ...subIssues.rows.map((r) => r.external_id)];
  // Docs/decisions/0075: one call names the issues changed since the last poll; only those are read again. The
  // others come from the cache (the resume pass needs their state), and without that call every one is read.
  const since = cursors.polled ? new Date(Date.parse(cursors.polled) - 60_000).toISOString() : null;
  const changed = since && tracker.changedSince ? await tracker.changedSince(since).catch(() => null) : null;
  const polledAt = new Date().toISOString();
  for (const ref of refs.filter((r) => !listed.has(r))) {
    if (!changed || changed.has(ref)) forgetIssue(tracker, ref);
    const issue = await tracker.getIssue(ref).catch(() => null);
    if (!issue) continue;
    seen.set(issue.externalId, issue);
    ingested += await ingest(
      ctx,
      binding,
      `poll:${binding.id}:issue:${issue.externalId}:${issue.updatedAt}`,
      'issue.polled',
      { source: 'poll', bindingId: binding.id, issue },
    );
  }
  // Docs/decisions/0036: a rejected item's issue stays open, and a comment on it (`/factory replan`) lists it again;
  // its comments are read so a person can overrule the rejection.
  const reopenable = tracked.filter((w) => w.state === 'rejected' && listed.has(w.externalId));
  for (const wi of [...open, ...reopenable]) {
    for (const c of await tracker.listCommentsSince(wi.externalId, cursors.comments)) {
      ingested += await ingest(ctx, binding, `poll:${binding.id}:comment:${c.id}`, 'comment.polled', {
        source: 'poll',
        bindingId: binding.id,
        comment: c,
      });
      if (c.createdAt > commentCursor) commentCursor = c.createdAt;
    }
  }
  // Docs/decisions/0052: comments in the conversation of the factory's pull requests are the item's comments too.
  for (const wi of open) {
    const number = await prNumberOf(ctx.db, wi.id);
    if (!number) continue;
    for (const c of await tracker.listCommentsSince(number, cursors.comments).catch(() => [])) {
      ingested += await ingest(ctx, binding, `poll:${binding.id}:comment:${c.id}`, 'comment.polled', {
        source: 'poll',
        bindingId: binding.id,
        comment: c,
        pr: number,
      });
      if (c.createdAt > commentCursor) commentCursor = c.createdAt;
    }
  }
  // Docs/decisions/0050: a person merged or closed the factory's pull request.
  await pollPullRequests(ctx, tracker, open);
  // Docs/decisions/0077: the nightly cleanup keeps only the newest of these per binding.
  await appendEvent(ctx.db, {
    projectId: binding.projectId,
    type: 'reconcile.cursor',
    data: { binding: binding.id, issues: cursor, comments: commentCursor, ingested, polled: polledAt },
  });
  await resumeStalled(ctx, binding, tracker, seen);
}

async function latestCursor(
  ctx: AppContext,
  binding: BindingRow,
): Promise<{ issues: string; comments: string; polled?: string }> {
  const rows = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.projectId, binding.projectId), eq(events.type, 'reconcile.cursor')))
    .orderBy(desc(events.id))
    .limit(50);
  const mine = rows.find((r) => (r.data as { binding?: string }).binding === binding.id);
  return (
    (mine?.data as { issues: string; comments: string; polled?: string } | undefined) ?? {
      issues: '',
      comments: '',
    }
  );
}

export async function ingest(
  ctx: AppContext,
  binding: BindingRow,
  deliveryId: string,
  eventType: string,
  payload: PolledPayload,
): Promise<number> {
  const id = newId();
  const r = await ctx.db
    .insert(inboundEvents)
    .values({ id, provider: binding.provider, deliveryId, eventType, payload })
    .onConflictDoNothing()
    .returning({ id: inboundEvents.id });
  if (!r.length) return 0;
  await ctx.queue.send('intake', { inboundEventId: id }, { singletonKey: `intake:${id}` });
  return 1;
}

/** Binding verification (section 7.2) plus the harness checks shared by both providers. */
export async function verifyJob(ctx: AppContext, data: { bindingId: string }): Promise<void> {
  const [binding] = await ctx.db.select().from(bindings).where(eq(bindings.id, data.bindingId));
  if (!binding) return;
  const { config } = await loadProject(ctx.db, binding.projectId);
  const tracker = await ctx.trackers.forBinding(binding);
  const results = await tracker.verify();
  for (const h of ['claude_code', 'codex'] as const) {
    const version = ctx.harnessVersions[h];
    if (config.harnesses[h].slots === 0) continue;
    results.push({
      check: `Harness ${h}`,
      ok: ctx.harnessAvailable(h, config),
      warning: h === 'codex' && !version ? true : undefined,
      detail: version
        ? `version ${version}${config.harnesses[h].pinned_version ? `, pinned ${config.harnesses[h].pinned_version}` : ''}`
        : 'not installed',
      fix: version
        ? 'Install the pinned version or set allow_unpinned'
        : `Install the CLI and sign in once (\`${h === 'codex' ? 'codex login' : 'claude'}\`); the factory uses that login and your ${h === 'codex' ? '~/.codex/config.toml' : '~/.claude/settings.json'}`,
    });
  }
  results.push(await sandboxCheck(ctx.env, config));
  const ok = results.every((r) => r.ok || r.warning);
  await ctx.db
    .update(bindings)
    .set({ status: ok ? 'verified' : 'failed', verification: results, verifiedAt: ok ? new Date() : null })
    .where(eq(bindings.id, binding.id));
  await appendEvent(ctx.db, {
    projectId: binding.projectId,
    type: 'binding.verified',
    data: { binding: binding.id, ok, failed: results.filter((r) => !r.ok).map((r) => r.check) },
  });
  if (ok) {
    await ctx.queue.send('reconcile', { bindingId: binding.id }, { singletonKey: `reconcile:${binding.id}` });
    // Docs/decisions/0059: writes that died while the binding was broken (an expired token) get another round.
    await reviveOutbox(ctx.db, { projectId: binding.projectId, provider: binding.provider });
  }
  ctx.notify();
}

/** judge job: intake.triage, routed by code (section 10.4). */
export async function judgeJob(
  ctx: AppContext,
  data: { workItemId: string; checkpoint: string },
): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || item.state !== 'triaging') return;
  const { project } = await loadProject(ctx.db, item.projectId);
  if (item.kind === 'scheduled') {
    // A schedule already says what to do: no Jev question, straight to planning with its playbook.
    const playbook = (item.triage as { playbook?: string } | null)?.playbook;
    return routeTriage(ctx, item.id, {
      route: 'auto',
      kind: 'scheduled',
      readiness: 5,
      size: null,
      highRisk: false,
      areas: [],
      duplicateOf: null,
      duplicateAboveAuto: false,
      reason: `scheduled job (playbook ${playbook})`,
      judgmentId: null,
      ...(playbook ? { playbook } : {}),
    });
  }
  const t = await ctx.judgments.triage(project, item);
  await routeTriage(ctx, item.id, t);
}

export async function routeTriage(
  ctx: AppContext,
  workItemId: string,
  triage: Awaited<ReturnType<AppContext['judgments']['triage']>>,
): Promise<void> {
  let t = triage;
  // Docs/decisions/0036: only work still in progress makes an issue a duplicate, named by its key.
  if (t.duplicateOf !== null) {
    const [item] = await ctx.db
      .select({ projectId: workItems.projectId })
      .from(workItems)
      .where(eq(workItems.id, workItemId));
    const key = item
      ? matchDuplicate(t.duplicateOf, await duplicateCandidates(ctx.db, item.projectId, workItemId, 1000))
      : null;
    if (key === null)
      ctx.logger.info(
        { work_item: workItemId, duplicate_of: t.duplicateOf },
        'triage named a duplicate that is not open work; ignored',
      );
    t = key === null ? { ...t, duplicateOf: null, duplicateAboveAuto: false } : { ...t, duplicateOf: key };
  }
  await ctx.db
    .update(workItems)
    .set({ triage: t, size: t.size, riskFlags: t.highRisk ? ['high_risk'] : [] })
    .where(eq(workItems.id, workItemId));
  await ctx.engine.workItem(
    workItemId,
    {
      type: 'triage.routed',
      route: t.route,
      kind: t.kind,
      readiness: t.readiness,
      duplicateOf: t.duplicateOf,
      reason: t.reason,
    },
    { duplicateAboveAuto: t.duplicateAboveAuto },
  );
  ctx.notify();
}

/** supervisor job: plan / replan / triage (section 11). Plans are validated in code before they apply. */
export async function supervisorJob(
  ctx: AppContext,
  data: { workItemId: string; mode: 'plan' | 'replan' | 'triage'; note: string | null; attempt: number },
): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item) return;
  const { project, config } = await loadProject(ctx.db, item.projectId);
  if (data.mode === 'triage') {
    if (item.state !== 'triaging') return;
    const t = await ctx.supervisor.triage(project, item);
    // The supervisor's answer is routed as auto (section 6.1, "then re-route as auto").
    await routeTriage(ctx, item.id, { ...t, route: t.route === 'human' ? 'human' : 'auto' });
    return;
  }
  const expected = data.mode === 'plan' ? 'planning' : 'replanning';
  if (item.state !== expected) return;

  const errorsOf = async (o: Awaited<ReturnType<typeof ctx.supervisor.plan>>) =>
    o.ok ? planErrors(ctx, o.plan, config, item) : o.errors;
  // Docs/decisions/0049: files P1 found a task needed join that task when the replan keeps its key.
  const needed = data.mode === 'replan' ? await neededPaths(ctx, item.id) : new Map<string, string[]>();
  const widen = (o: Awaited<ReturnType<typeof ctx.supervisor.plan>>) => {
    if (!o.ok || !needed.size) return o;
    const w = widenNeededPaths(o.plan.tasks, needed, config.policies.forbidden_paths);
    if (!w.widened.length) return o;
    const notes = w.widened.map(
      (x) => `${x.key} may also change ${x.paths.join(', ')}: its last run needed them.`,
    );
    return { ...o, plan: { ...o.plan, tasks: w.tasks, assumptions: [...o.plan.assumptions, ...notes] } };
  };
  // Section 11.1 with docs/decisions/0063: a rejected plan goes back to the supervisor with the errors, as often as
  // the budget allows. Planning stops when the budget is used up (a person raises it), when the item is no longer
  // being planned (paused, stopped), or when an attempt spent nothing, which the budget could never stop.
  let attempt = data.attempt;
  let note = data.note;
  let outcome: Awaited<ReturnType<typeof ctx.supervisor.plan>>;
  let finalErrors: string[];
  let unchanged = false;
  for (;;) {
    if (await overBudget(ctx.db, item.id, project.id, config)) {
      await ctx.engine.workItem(item.id, {
        type: 'budget.exceeded',
        reason:
          'The budget is used up while planning; raise it with `/factory budget <usd>`, then `/factory retry`.',
      });
      return;
    }
    // Docs/decisions/0064: the supervisor's quota counts everything it spent on this work item.
    const quota = await quotaUsedUp(ctx.db, {
      roleId: 'supervisor',
      capUsd: await roleQuotaUsd(ctx.db, 'supervisor'),
      workItemId: item.id,
      taskId: null,
    });
    if (quota.used) {
      await ctx.engine.workItem(item.id, {
        type: 'budget.exceeded',
        reason: `The supervisor has spent $${quota.spent.toFixed(2)}, its whole spend for this issue, while planning. Raise its spend per task (or make it unlimited) in Agent roles and publish, then \`/factory retry\`.`,
      });
      return;
    }
    const started = new Date();
    outcome = widen(await ctx.supervisor.plan(project, item, data.mode, note, attempt));
    finalErrors = await errorsOf(outcome);
    // Docs/decisions/0077: a replan that returns the plan it replaces would fail the same way again.
    if (
      data.mode === 'replan' &&
      outcome.ok &&
      !finalErrors.length &&
      (await replanAfterFailure(ctx, item.id)) &&
      (await sameAsActivePlan(ctx, item.id, outcome.plan))
    ) {
      if (unchanged) {
        await ctx.engine.workItem(item.id, {
          type: 'plan.invalid',
          attempt,
          errors: [UNCHANGED_PLAN, 'The supervisor returned the same plan twice in a row; a person decides.'],
        });
        return;
      }
      unchanged = true;
      finalErrors = [UNCHANGED_PLAN];
    }
    if (outcome.ok && !finalErrors.length) break;
    await appendEvent(ctx.db, {
      projectId: project.id,
      workItemId: item.id,
      type: 'plan.rejected',
      data: { errors: finalErrors, attempt },
    });
    ctx.logger.warn({ work_item: item.id, errors: finalErrors, attempt }, 'plan rejected');
    const [now] = await ctx.db
      .select({ state: workItems.state })
      .from(workItems)
      .where(eq(workItems.id, item.id));
    if (now?.state !== expected) return;
    if (!outcome.ok && outcome.terminal) {
      await ctx.engine.workItem(item.id, { type: 'plan.invalid', attempt, errors: finalErrors });
      return;
    }
    const free = (await spentSince(ctx.db, { workItemId: item.id, since: started })) <= 0;
    if (free) {
      const errors = [
        ...finalErrors,
        'the last attempt spent nothing, so the budget cannot stop another: check that the supervisor CLI is signed in and that factory.yaml prices its runs',
      ];
      await ctx.engine.workItem(item.id, { type: 'plan.invalid', attempt, errors });
      return;
    }
    note = `${data.note ? `${data.note}\n\n` : ''}Your last plan was rejected:\n${finalErrors.join('\n')}`;
    attempt += 1;
  }
  const [last] = await ctx.db
    .select({ v: plans.version })
    .from(plans)
    .where(eq(plans.workItemId, item.id))
    .orderBy(desc(plans.version))
    .limit(1);
  await ctx.db.insert(plans).values({
    id: newId(),
    workItemId: item.id,
    version: (last?.v ?? 0) + 1,
    body: outcome.plan,
    runId: outcome.runId,
    active: false,
  });
  const noChange = outcome.plan.no_change;
  await ctx.engine.workItem(
    item.id,
    noChange !== null ? { type: 'plan.no_change', reason: noChange.trim() } : { type: 'plan.valid' },
  );
  ctx.notify();
}

/** P1 decisions on this item: the files each task key needed outside its paths (docs/decisions/0049). */
async function neededPaths(ctx: AppContext, workItemId: string): Promise<Map<string, string[]>> {
  const rows = await ctx.db
    .select({ data: events.data })
    .from(events)
    .where(and(eq(events.workItemId, workItemId), eq(events.type, 'decision.created')));
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const d = r.data as { rule?: string; task_key?: string; paths?: string[] };
    if (d.rule !== 'P1' || !d.task_key || !d.paths) continue;
    out.set(d.task_key, [...new Set([...(out.get(d.task_key) ?? []), ...d.paths])]);
  }
  return out;
}

async function planErrors(
  ctx: AppContext,
  plan: Plan,
  config: ReturnType<typeof configOf>,
  item: Pick<typeof workItems.$inferSelect, 'id' | 'kind' | 'triage' | 'state'>,
): Promise<string[]> {
  const schema = validate<Plan>('plan', plan);
  if (!schema.ok) return schema.errors;
  const published = await ctx.db
    .select({ id: roles.id, spec: roleVersions.spec })
    .from(roles)
    .innerJoin(
      roleVersions,
      and(eq(roleVersions.roleId, roles.id), eq(roleVersions.version, roles.currentVersion)),
    )
    .where(and(eq(roles.archived, false), eq(roleVersions.published, true)));
  const roleMap = new Map(
    published.map((r) => {
      const spec = parseRoleSpec(r.spec);
      const unavailable = roleUnavailable(ctx, spec) ?? undefined;
      return [
        r.id,
        {
          writes: item.kind !== 'question' && spec.group === 'worker' && spec.output_schema === 'work_report',
          unavailable,
        },
      ];
    }),
  );
  const installed = new Set(
    (['claude_code', 'codex'] as const).filter((h) => ctx.harnessAvailable(h, config)),
  );
  const readiness = (item.triage as { readiness?: number } | null)?.readiness ?? null;
  const playbook = ctx.supervisor.followsPlaybooks ? playbookFor(ctx.registry, item) : null;
  const small = smallIssue(playbook, item, config);
  const errors = validatePlan(plan, {
    roles: roleMap,
    installedHarnesses: installed,
    playbook,
    readiness,
    budgetMinutes: config.budgets.per_work_item_minutes,
    small,
  });
  if (
    !errors.length &&
    item.state === 'replanning' &&
    !small &&
    playbook?.order_rules.includes('contract_before_parallel')
  )
    return contractReplanErrors(ctx, item.id, plan);
  return errors;
}

/**
 * needs_info (section 6.1): a read-only analyst `clarify` run turns the issue into at most five questions,
 * posted as one comment. A human reply moves the item back to triage. The job is not retried by the queue and
 * is re-sent on restart, so it runs once per needs_info entry and posts a generic question when the run fails:
 * the "Questions follow" comment is never left without questions.
 */
/** The clarify questions for this needs_info stay, already queued: the item waits on a person. */
export async function clarifyQueued(
  ctx: AppContext,
  item: { id: string; updatedAt: Date },
): Promise<boolean> {
  const posted = await ctx.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(eq(outbox.idempotencyKey, clarifyKey(item)));
  return posted.length > 0;
}
const clarifyKey = (item: { id: string; updatedAt: Date }) =>
  `${item.id}:comment:clarify:${item.updatedAt.getTime()}`;

export async function analystJob(ctx: AppContext, data: { workItemId: string }): Promise<void> {
  const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, data.workItemId));
  if (!item || item.state !== 'needs_info') return;
  const idempotencyKey = clarifyKey(item);
  if (await clarifyQueued(ctx, item)) return;
  const { project } = await loadProject(ctx.db, item.projectId);
  const prompt = capBriefing([
    { name: 'header', full: `# Analyst briefing\n\nMode: clarify\nWork item: ${item.externalKey}` },
    {
      name: 'task',
      full: [
        '## Task',
        '',
        'The issue below is not ready for work. Do not change any files.',
        'Put at most five short, specific questions in `open_questions`: the answers must let someone write',
        'testable acceptance criteria. Use `summary` for one sentence on what is unclear, and set status to done.',
        'Do not ask what the project preferences below already answer.',
      ].join('\n'),
    },
    ...((p) => (p ? [p] : []))(await preferencesBriefing(ctx.db, project.id)),
    await issueSection(ctx, project, item),
  ]);
  let report: WorkReport | null = null;
  try {
    const r = await runRole(ctx, {
      project,
      item,
      roleId: 'analyst',
      kind: 'worker',
      schema: getSchema('work_report'),
      prompt,
      label: 'clarify',
      profile: RUN_PROFILES.clarify,
    });
    // Stopped with the orchestrator (or the item): post nothing, so recover() runs it again on the next start.
    if (r.error === 'cancelled') return;
    report = r.output as WorkReport | null;
  } catch (err) {
    // Docs/decisions/0076: out of usage, the questions wait for the reset rather than going out generic.
    if (isUsageLimited(err)) throw err;
    ctx.logger.warn({ err, work_item: item.id }, 'clarify run failed; posting the generic question');
  }
  const questions = (report?.open_questions ?? []).slice(0, 5);
  const body = [
    marker('status', { item: item.externalKey, step: 'clarify' }),
    `**Factory needs more detail on ${item.externalKey}.** ${report?.summary ?? ''}`.trim(),
    '',
    ...(questions.length
      ? questions.map((q, i) => `${i + 1}. ${q}`)
      : ['Please describe the expected behavior and how to tell it works.']),
    '',
    'Reply on this issue and the factory will triage it again. It asks only once: whatever your reply leaves open,',
    'or leaves to the factory ("you decide"), it decides with best practice and lists as assumptions in the plan.',
  ].join('\n');
  await enqueueOutbox(ctx.db, {
    projectId: project.id,
    provider: item.provider as Provider,
    op: { op: 'comment.upsert', issue: item.externalId, body },
    idempotencyKey,
  });
  ctx.notify();
}

export const UNCHANGED_PLAN =
  'The new plan is the same as the plan it replaces (the same tasks, roles, goals, paths and criteria), so it would fail the same way. Change the approach: another split, role, goal or criterion, as the reports and decisions show.';

/** Docs/decisions/0077: whether a plan has the same tasks as the item's active plan. */
export async function sameAsActivePlan(ctx: AppContext, workItemId: string, plan: Plan): Promise<boolean> {
  const [active] = await ctx.db
    .select({ body: plans.body })
    .from(plans)
    .where(and(eq(plans.workItemId, workItemId), eq(plans.active, true)));
  if (!active) return false;
  return planShape(active.body as Plan) === planShape(plan);
}

/** The part of a plan that decides what runs: each task's key, role, goal, paths, order and criteria. */
export function planShape(plan: Pick<Plan, 'tasks'>): string {
  const norm = (x: unknown) =>
    String(x ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  return JSON.stringify(
    [...(plan.tasks ?? [])]
      .map((t) => ({
        key: t.key,
        role: t.role,
        goal: norm(t.goal),
        paths: [...(t.allowed_paths ?? [])].sort(),
        after: [...(t.depends_on ?? [])].sort(),
        criteria: (t.acceptance ?? []).map((c) => norm((c as { text?: string }).text)),
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  );
}

/**
 * Whether the item is replanning because a task's round failed (Act: R10, P1, F2, R14, C3), not because a person
 * asked (`/factory replan`): a person may be told the plan stands.
 */
async function replanAfterFailure(ctx: AppContext, workItemId: string): Promise<boolean> {
  const r = await ctx.db.execute<{ event: string | null }>(sql`
    select data->>'event' as event from events
    where work_item_id = ${workItemId} and type = 'work_item.state' and data->>'to' = 'replanning'
    order by id desc limit 1`);
  return r.rows[0]?.event === 'task.replan_requested';
}
