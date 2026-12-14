import { createHmac } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { isRetiredCheck } from '@factory/checks';
import {
  events,
  and,
  appendEvent,
  asc,
  bindings,
  checks,
  decisions,
  desc,
  eq,
  findings,
  gt,
  inArray,
  inboundEvents,
  judgments,
  newId,
  outbox,
  plans,
  projects,
  runs,
  schedules,
  sql,
  tasks,
  trackerLinks,
  workItems,
} from '@factory/db';
import { WAITING_ON_PERSON } from '@factory/engine';
import { checkCommand, safeEqual } from '@factory/trackers';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { z } from 'zod';
import { applyCommand } from '../commands';
import type { AppContext } from '../context';
import { dismissOutbox, reviveOutbox } from '../outbox';
import {
  SetupError,
  bindGithub,
  bindLinear,
  createProject,
  publicBinding,
  updateProjectSettings,
} from '../projects';
import { workItemTiming } from '../timing';
import { boardCards, openItem, registerConsoleApi } from './console-api';
import { registerConversationApi } from './conversation-api';
import { eventStreams } from './event-streams';
import { serveConsole } from './static';
import { registerSystemApi } from './system-api';

export type ServerDeps = { ctx: AppContext; version: string; listeners: Set<(projectId?: string) => void> };

const SESSION_COOKIE = 'factory_session';

function sessionValue(adminToken: string): string {
  return createHmac('sha256', adminToken).update('factory-console-session').digest('hex');
}

function readCookie(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** Docs/decisions/0103: authentication is enabled only when FACTORY_ADMIN_TOKEN is nonempty. */
export function isAuthorized(req: FastifyRequest, adminToken: string): boolean {
  if (!adminToken) return true;
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (bearer && safeEqual(bearer, adminToken)) return true;
  const cookie = readCookie(req, SESSION_COOKIE);
  return cookie !== null && safeEqual(cookie, sessionValue(adminToken));
}

const ProjectBody = z.object({ config: z.union([z.string(), z.record(z.string(), z.unknown())]) });
const LinearBindingBody = z.object({ token: z.string().min(1), team_key: z.string().min(1).optional() });
const GithubBindingBody = z.object({
  token: z.string().min(1),
  owner: z.string().optional(),
  repo: z.string().optional(),
  project_number: z.number().int().nullable().optional(),
});

function bad(reply: FastifyReply, error: string, code = 400) {
  return reply.code(code).send({ error });
}

/** Runs a projects.ts call and answers a SetupError with its status. */
async function setup(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SetupError) return bad(reply, err.message, err.status);
    throw err;
  }
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { ctx } = deps;
  const app = Fastify({
    loggerInstance: ctx.logger as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 5 * 1024 * 1024,
  });

  // Webhooks need the raw body for signature checks.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    if (req.url.startsWith('/webhooks/')) return done(null, body);
    try {
      done(null, (body as Buffer).length ? JSON.parse((body as Buffer).toString('utf8')) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.url.startsWith('/api/session')) return;
    if (!isAuthorized(req, ctx.env.FACTORY_ADMIN_TOKEN))
      return reply.code(401).send({ error: 'sign in first' });
  });

  registerConsoleApi(app, ctx);
  registerConversationApi(app, ctx);
  const openStream = eventStreams(app);
  registerSystemApi(app, ctx, deps.version, openStream);
  serveConsole(app, ctx.env.FACTORY_CONSOLE_DIR);

  // Docs/decisions/0081: the gh broker. Only from this computer, and only with a live run's capability; the session
  // check above does not apply (the agent has no console session).
  app.post('/internal/gh', async (req, reply) => {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip);
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const r =
      local && token && ctx.ghBroker
        ? await ctx.ghBroker.call(token, (req.body as { argv?: unknown })?.argv)
        : null;
    if (!r)
      return reply
        .code(403)
        .send({ stdout: '', stderr: 'gh: this run may not use the factory gh broker\n', code: 1 });
    return r;
  });

  app.get('/health', async (_req, reply) => {
    try {
      await ctx.db.execute(sql`select 1`);
      return { ok: true, version: deps.version, db: 'ok', harnesses: ctx.harnessVersions };
    } catch (err) {
      ctx.logger.error({ err }, 'health check failed');
      return reply.code(503).send({ ok: false, version: deps.version, db: 'unreachable' });
    }
  });

  app.post('/api/session', async (req, reply) => {
    if (!ctx.env.FACTORY_ADMIN_TOKEN) return { ok: true };
    const token = (req.body as { token?: string } | null)?.token ?? '';
    if (!safeEqual(token, ctx.env.FACTORY_ADMIN_TOKEN)) return bad(reply, 'wrong token', 401);
    const secure = ctx.env.FACTORY_PUBLIC_URL?.startsWith('https://') ? '; Secure' : '';
    reply.header(
      'set-cookie',
      `${SESSION_COOKIE}=${sessionValue(ctx.env.FACTORY_ADMIN_TOKEN)}; HttpOnly; SameSite=Strict; Path=/${secure}`,
    );
    return { ok: true };
  });
  app.delete('/api/session', async (_req, reply) => {
    reply.header('set-cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
    return { ok: true };
  });

  // Projects -------------------------------------------------------------------------------------------
  app.get('/api/projects', async () => {
    const rows = await ctx.db.select().from(projects).orderBy(asc(projects.createdAt));
    const binds = await ctx.db.select().from(bindings);
    return rows.map((p) => ({
      ...p,
      bindings: binds.filter((b) => b.projectId === p.id).map(publicBinding),
    }));
  });

  app.post('/api/projects', async (req, reply) => {
    const body = ProjectBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { config }');
    return setup(reply, async () => reply.code(201).send(await createProject(ctx, body.data.config)));
  });

  app.get('/api/projects/:id/settings', async (req, reply) => {
    const [p] = await ctx.db
      .select()
      .from(projects)
      .where(eq(projects.id, (req.params as { id: string }).id));
    return p ? p.config : bad(reply, 'not found', 404);
  });

  app.put('/api/projects/:id/settings', async (req, reply) =>
    setup(
      reply,
      async () => (await updateProjectSettings(ctx, (req.params as { id: string }).id, req.body)).config,
    ),
  );

  // Bindings (section 7.2) ------------------------------------------------------------------------------
  app.post('/api/projects/:id/bindings/:provider', async (req, reply) => {
    const { id, provider } = req.params as { id: string; provider: string };
    if (provider !== 'github' && provider !== 'linear')
      return bad(reply, 'provider must be github or linear', 400);
    const [project] = await ctx.db.select().from(projects).where(eq(projects.id, id));
    if (!project) return bad(reply, 'project not found', 404);
    if (provider === 'linear') {
      const body = LinearBindingBody.safeParse(req.body);
      if (!body.success) return bad(reply, 'body must be { token, team_key? }');
      return setup(reply, async () =>
        reply.code(202).send(publicBinding(await bindLinear(ctx, project, body.data))),
      );
    }
    const body = GithubBindingBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { token, owner?, repo?, project_number? }');
    return setup(reply, async () =>
      reply.code(202).send(publicBinding(await bindGithub(ctx, project, body.data))),
    );
  });

  app.post('/api/bindings/:id/verify', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const [b] = await ctx.db
      .update(bindings)
      .set({ status: 'pending' })
      .where(eq(bindings.id, id))
      .returning();
    if (!b) return bad(reply, 'not found', 404);
    await ctx.queue.send('verify', { bindingId: id }, { singletonKey: `verify:${id}` });
    return reply.code(202).send(publicBinding(b));
  });

  app.post('/api/bindings/:id/reconcile', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    await ctx.queue.send('reconcile', { bindingId: id }, { singletonKey: `reconcile:${id}` });
    return reply.code(202).send({ queued: true });
  });

  app.delete('/api/bindings/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const [b] = await ctx.db.delete(bindings).where(eq(bindings.id, id)).returning();
    return b ? { deleted: true } : bad(reply, 'not found', 404);
  });

  // Work items ------------------------------------------------------------------------------------------
  app.get('/api/projects/:id/schedules', async (req) =>
    ctx.db
      .select()
      .from(schedules)
      .where(eq(schedules.projectId, (req.params as { id: string }).id))
      .orderBy(asc(schedules.name)),
  );

  app.get('/api/projects/:id/work-items', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as {
      state?: string;
      source?: string;
      view?: string;
      q?: string;
      limit?: string;
      offset?: string;
    };
    const conds = [eq(workItems.projectId, id)];
    if (q.state)
      conds.push(inArray(workItems.state, q.state.split(',') as Array<typeof workItems.$inferSelect.state>));
    if (q.source === 'github' || q.source === 'linear') conds.push(eq(workItems.provider, q.source));
    if (q.view === 'history') {
      const page = z
        .object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
          offset: z.coerce.number().int().min(0).max(2147483647).default(0),
          q: z.string().default(''),
        })
        .safeParse(q);
      if (!page.success) return bad(reply, 'invalid page');
      const { limit, offset, q: search } = page.data;
      if (search) conds.push(sql`strpos(lower(concat_ws(' ',external_key,title,state)),lower(${search}))>0`);
      const rows = await ctx.db
        .select({
          id: workItems.id,
          externalKey: workItems.externalKey,
          title: workItems.title,
          kind: workItems.kind,
          state: workItems.state,
          spentUsd: workItems.spentUsd,
          updatedAt: workItems.updatedAt,
        })
        .from(workItems)
        .where(and(...conds))
        .orderBy(desc(workItems.updatedAt), desc(workItems.id))
        .limit(limit + 1)
        .offset(offset);
      return { items: rows.slice(0, limit), hasMore: rows.length > limit };
    }
    if (q.view === 'board') {
      const rows = await ctx.db
        .select({
          id: workItems.id,
          provider: workItems.provider,
          externalKey: workItems.externalKey,
          title: workItems.title,
          kind: workItems.kind,
          state: workItems.state,
          pausedFrom: workItems.pausedFrom,
          riskFlags: workItems.riskFlags,
          createdAt: workItems.createdAt,
          spentUsd: workItems.spentUsd,
        })
        .from(workItems)
        .where(and(...conds, openItem))
        .orderBy(desc(workItems.updatedAt));
      const cards = await boardCards(ctx, rows);
      return rows.map((i) => ({ ...i, board: cards.get(i.id) }));
    }
    const items = await ctx.db
      .select()
      .from(workItems)
      .where(and(...conds))
      .orderBy(desc(workItems.updatedAt));
    // Board data (13.1): each open item carries its PDCA stage, active agents and flag.
    const cards = await boardCards(ctx, items);
    return items.map((i) => ({ ...i, board: cards.get(i.id) ?? null }));
  });

  app.get('/api/work-items/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, id));
    if (!item) return bad(reply, 'not found', 404);
    const [plan] = await ctx.db
      .select()
      .from(plans)
      .where(and(eq(plans.workItemId, id), eq(plans.active, true)));
    const taskRows = plan
      ? await ctx.db.select().from(tasks).where(eq(tasks.planId, plan.id)).orderBy(asc(tasks.createdAt))
      : [];
    const taskIds = taskRows.map((t) => t.id);
    return {
      item,
      plan: plan ?? null,
      tasks: taskRows,
      taskTodos: taskIds.length
        ? await ctx.db
            .select()
            .from(events)
            .where(
              and(
                inArray(events.taskId, taskIds),
                inArray(events.type, [
                  'task.todo.planned',
                  'task.todo.started',
                  'task.todo.verified',
                  'task.todo.blocked',
                  'task.todo.rejected',
                ]),
              ),
            )
            .orderBy(asc(events.id))
        : [],
      runs: await ctx.db
        .select()
        .from(runs)
        .where(eq(runs.workItemId, id))
        .orderBy(desc(runs.createdAt))
        .limit(100),
      checks: taskIds.length
        ? await ctx.db
            .select()
            .from(checks)
            .where(inArray(checks.taskId, taskIds))
            .orderBy(asc(checks.createdAt))
            .then((rows) => rows.filter((c) => !isRetiredCheck(c.name)))
        : [],
      judgments: await ctx.db
        .select()
        .from(judgments)
        .where(eq(judgments.workItemId, id))
        .orderBy(desc(judgments.createdAt))
        .limit(100),
      decisions: await ctx.db
        .select()
        .from(decisions)
        .where(eq(decisions.workItemId, id))
        .orderBy(asc(decisions.createdAt)),
      trackerLinks: await ctx.db
        .select()
        .from(trackerLinks)
        .where(inArray(trackerLinks.entityId, [id, ...taskIds])),
      // Docs/decisions/0028
      findings: await ctx.db
        .select()
        .from(findings)
        .where(eq(findings.workItemId, id))
        .orderBy(asc(findings.createdAt)),
    };
  });

  // Docs/decisions/0066: elapsed time by PDCA phase, task, cycle and attempt, from the ledger.
  app.get('/api/work-items/:id/timing', async (req, reply) => {
    const { id } = req.params as { id: string };
    const timing = await workItemTiming(ctx, id);
    return timing ?? bad(reply, 'not found', 404);
  });

  // Section 13.2: the same commands as 7.5, actor = the console user; stored with source console:<uuid>.
  app.post('/api/work-items/:id/commands', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({ command: z.string().min(1), args: z.array(z.string()).default([]) })
      .safeParse(req.body);
    if (!body.success) return bad(reply, body.error.issues.map((i) => i.message).join('; '));
    const [item] = await ctx.db.select().from(workItems).where(eq(workItems.id, id));
    if (!item) return bad(reply, 'not found', 404);
    const r = await applyCommand(ctx, {
      item,
      actor: 'console',
      sourceId: `console:${newId()}`,
      parsed: checkCommand(body.data.command, body.data.args),
      hasWriteAccess: true,
      reply: false,
    });
    if (!r.accepted) return reply.code(409).send({ id: r.id, accepted: false, error: r.reason });
    return { id: r.id, accepted: true };
  });

  app.get('/api/runs/:id', async (req, reply) => {
    const [run] = await ctx.db
      .select()
      .from(runs)
      .where(eq(runs.id, (req.params as { id: string }).id));
    return run ?? bad(reply, 'not found', 404);
  });

  app.get('/api/runs/:id/transcript', async (req, reply) => {
    const [run] = await ctx.db
      .select()
      .from(runs)
      .where(eq(runs.id, (req.params as { id: string }).id));
    if (!run?.transcriptPath || !existsSync(run.transcriptPath)) return bad(reply, 'no transcript', 404);
    reply.header('content-type', 'application/x-ndjson');
    reply.header('content-disposition', `attachment; filename="${run.id}.jsonl"`);
    return reply.send(createReadStream(run.transcriptPath));
  });

  // Items waiting on a person, newest first (section 13.1).
  app.get('/api/attention', async () => {
    const waiting = await ctx.db
      .select()
      .from(workItems)
      .where(inArray(workItems.state, [...WAITING_ON_PERSON]))
      .orderBy(desc(workItems.updatedAt));
    const reasons = await ctx.db.execute<{ work_item_id: string; reason: string | null }>(sql`
      select distinct on (work_item_id) work_item_id, data->>'reason' as reason from events
      where type = 'attention.changed' and work_item_id is not null order by work_item_id, id desc`);
    const byItem = new Map(reasons.rows.map((r) => [r.work_item_id, r.reason]));
    const dead = await ctx.db
      .select()
      .from(outbox)
      .where(eq(outbox.status, 'dead'))
      .orderBy(desc(outbox.createdAt))
      .limit(50);
    // Section 8.4: a harness whose latest health check failed (pinned but missing, or a version mismatch).
    const health = await ctx.db.execute<{
      project_id: string;
      data: { harness: string; version: string | null; pinned: string | null; ok: boolean; reason: string };
      created_at: string;
    }>(sql`
      select distinct on (project_id, data->>'harness') project_id, data, created_at from events
      where type = 'harness.health' order by project_id, data->>'harness', id desc`);
    return [
      ...health.rows
        .filter((h) => !h.data.ok && (h.data.version || h.data.pinned))
        .map((h) => ({
          kind: 'harness',
          projectId: h.project_id,
          harness: h.data.harness,
          reason: h.data.reason,
          since: h.created_at,
        })),
      ...waiting.map((w) => ({
        kind: 'work_item',
        workItemId: w.id,
        projectId: w.projectId,
        key: w.externalKey,
        title: w.title,
        state: w.state,
        reason: byItem.get(w.id) ?? null,
        since: w.updatedAt,
      })),
      ...dead.map((o) => ({
        kind: 'outbox',
        outboxId: o.id,
        projectId: o.projectId,
        op: o.op,
        reason: o.lastError,
        since: o.createdAt,
      })),
    ];
  });

  // Docs/decisions/0059: a dead tracker write gets another round (after the cause is fixed).
  app.post('/api/outbox/:id/retry', async (req, reply) => {
    const [row] = await ctx.db
      .select()
      .from(outbox)
      .where(eq(outbox.id, (req.params as { id: string }).id));
    if (!row) return bad(reply, 'not found', 404);
    const revived = await reviveOutbox(ctx.db, { projectId: row.projectId, id: row.id });
    if (!revived) return bad(reply, 'only a dead write can be retried', 409);
    ctx.notify();
    return { retried: true };
  });

  const dismissWrite = async (req: FastifyRequest, reply: FastifyReply, action: 'skip' | 'delete') => {
    const id = z
      .string()
      .uuid()
      .safeParse((req.params as { id: string }).id);
    if (!id.success) return bad(reply, 'invalid write id', 400);
    const result = await dismissOutbox(ctx.db, id.data, action);
    if (result === 'not_found') return bad(reply, 'not found', 404);
    if (result === 'conflict') return bad(reply, 'only a dead write can be skipped or deleted', 409);
    ctx.notify();
    return { [result]: true };
  };
  app.post('/api/outbox/:id/skip', (req, reply) => dismissWrite(req, reply, 'skip'));
  app.delete('/api/outbox/:id', (req, reply) => dismissWrite(req, reply, 'delete'));

  // Live events (section 13.2) ----------------------------------------------------------------------------
  app.get('/api/stream', async (req, reply) => {
    const q = req.query as { project?: string };
    const lastId = Number(req.headers['last-event-id'] ?? (req.query as { since?: string }).since ?? 0) || 0;
    // The starting point is fixed before the browser sees the stream open: it refetches on open (stream.ts), so
    // anything before this cursor is in that refetch and anything after it comes down the stream.
    let cursor = lastId;
    if (!cursor) {
      const [latest] = await ctx.db.select({ id: events.id }).from(events).orderBy(desc(events.id)).limit(1);
      cursor = latest?.id ?? 0;
    }
    if (!openStream(reply)) return;
    let closed = false;
    let pumping = false;
    const pump = async () => {
      if (closed || pumping) return;
      pumping = true;
      try {
        const conds = [gt(events.id, cursor)];
        if (q.project) conds.push(eq(events.projectId, q.project));
        const rows = await ctx.db
          .select()
          .from(events)
          .where(and(...conds))
          .orderBy(asc(events.id))
          .limit(500);
        if (closed || reply.raw.destroyed) return;
        for (const e of rows) {
          reply.raw.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
          cursor = e.id;
        }
      } finally {
        pumping = false;
      }
    };
    const notify = (projectId?: string) => {
      if (!projectId || !q.project || projectId === q.project)
        void pump().catch((err) => ctx.logger.warn({ err }, 'stream refresh failed'));
    };
    deps.listeners.add(notify);
    const heartbeat = setInterval(() => {
      reply.raw.write(': ping\n\n');
      notify();
    }, 15_000);
    reply.raw.once('close', () => {
      closed = true;
      clearInterval(heartbeat);
      deps.listeners.delete(notify);
    });
    await pump();
    return reply;
  });

  // Webhooks (section 7.3) --------------------------------------------------------------------------------
  app.post('/webhooks/github', async (req, reply) => {
    const raw = req.body as Buffer;
    let payload: { repository?: { full_name?: string }; hook_id?: number };
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return bad(reply, 'invalid json');
    }
    const repo = payload.repository?.full_name?.toLowerCase();
    const candidates = await ctx.db.select().from(bindings).where(eq(bindings.provider, 'github'));
    const binding = candidates.find((b) => {
      const r = b.externalRef as { owner: string; repo: string };
      return `${r.owner}/${r.repo}`.toLowerCase() === repo;
    });
    if (!binding) return bad(reply, 'unknown repository', 404);
    const tracker = await ctx.trackers.forBinding(binding);
    const headers = new Headers(
      Object.entries(req.headers).flatMap(([k, v]) =>
        typeof v === 'string' ? [[k, v] as [string, string]] : [],
      ),
    );
    const check = tracker.verifyWebhook(headers, raw);
    if (!check.ok) return bad(reply, 'bad signature', 401);
    if (check.eventType === 'ping') {
      await appendEvent(ctx.db, {
        projectId: binding.projectId,
        type: 'webhook.ping',
        data: { hook_id: String(payload.hook_id ?? ''), binding: binding.id },
      });
      return { ok: true };
    }
    const id = newId();
    const inserted = await ctx.db
      .insert(inboundEvents)
      .values({
        id,
        provider: 'github',
        deliveryId: check.deliveryId || id,
        eventType: check.eventType,
        payload,
      })
      .onConflictDoNothing()
      .returning({ id: inboundEvents.id });
    if (inserted.length)
      await ctx.queue.send('intake', { inboundEventId: id }, { singletonKey: `intake:${id}` });
    return { ok: true, duplicate: inserted.length === 0 };
  });

  // Linear has no repository in the payload: the binding is the one whose webhook secret signed it.
  app.post('/webhooks/linear', async (req, reply) => {
    const raw = req.body as Buffer;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return bad(reply, 'invalid json');
    }
    const headers = new Headers(
      Object.entries(req.headers).flatMap(([k, v]) =>
        typeof v === 'string' ? [[k, v] as [string, string]] : [],
      ),
    );
    let match: { binding: typeof bindings.$inferSelect; deliveryId: string; eventType: string } | null = null;
    for (const b of await ctx.db.select().from(bindings).where(eq(bindings.provider, 'linear'))) {
      const check = (await ctx.trackers.forBinding(b)).verifyWebhook(headers, raw);
      if (check.ok) {
        match = { binding: b, deliveryId: check.deliveryId, eventType: check.eventType };
        break;
      }
    }
    if (!match) return bad(reply, 'bad signature or stale payload', 401);
    const id = newId();
    const inserted = await ctx.db
      .insert(inboundEvents)
      .values({
        id,
        provider: 'linear',
        deliveryId: match.deliveryId || id,
        eventType: match.eventType,
        payload: { source: 'linear-webhook', bindingId: match.binding.id, body: payload },
      })
      .onConflictDoNothing()
      .returning({ id: inboundEvents.id });
    if (inserted.length)
      await ctx.queue.send('intake', { inboundEventId: id }, { singletonKey: `intake:${id}` });
    return { ok: true, duplicate: inserted.length === 0 };
  });

  return app;
}
