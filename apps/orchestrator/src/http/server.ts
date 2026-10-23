import { createHmac, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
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
import { parseFactoryConfig } from '@factory/registry';
import { checkCommand, safeEqual } from '@factory/trackers';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { z } from 'zod';
import { applyCommand } from '../commands';
import type { AppContext } from '../context';
import { syncSchedules, validateSchedules } from '../schedules';
import { boardCards, registerConsoleApi } from './console-api';
import { serveConsole } from './static';

export type ServerDeps = { ctx: AppContext; version: string; listeners: Set<() => void> };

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

/** Section 13.3: the console signs in with FACTORY_ADMIN_TOKEN; API clients may send it as a bearer token. */
export function isAuthorized(req: FastifyRequest, adminToken: string): boolean {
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

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { ctx } = deps;
  const app = Fastify({
    loggerInstance: ctx.logger as FastifyBaseLogger,
    disableRequestLogging: true,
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
  serveConsole(app, ctx.env.FACTORY_CONSOLE_DIR);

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
    let config: ReturnType<typeof parseFactoryConfig>;
    try {
      config = parseFactoryConfig(body.data.config);
      validateSchedules(config, ctx.registry.playbooks);
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
    const id = newId();
    const inserted = await ctx.db
      .insert(projects)
      .values({ id, slug: config.project.slug, name: config.project.name, config })
      .onConflictDoNothing()
      .returning();
    if (!inserted.length) return bad(reply, `project ${config.project.slug} exists`, 409);
    await syncSchedules(ctx.db, id, config);
    await appendEvent(ctx.db, {
      projectId: id,
      type: 'project.created',
      data: { slug: config.project.slug },
    });
    return reply.code(201).send(inserted[0]);
  });

  app.get('/api/projects/:id/settings', async (req, reply) => {
    const [p] = await ctx.db
      .select()
      .from(projects)
      .where(eq(projects.id, (req.params as { id: string }).id));
    return p ? p.config : bad(reply, 'not found', 404);
  });

  app.put('/api/projects/:id/settings', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    let config: ReturnType<typeof parseFactoryConfig>;
    try {
      config = parseFactoryConfig(req.body);
      validateSchedules(config, ctx.registry.playbooks);
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
    const [p] = await ctx.db
      .update(projects)
      .set({ config, name: config.project.name, updatedAt: new Date() })
      .where(eq(projects.id, id))
      .returning();
    if (!p) return bad(reply, 'not found', 404);
    await syncSchedules(ctx.db, id, config);
    await appendEvent(ctx.db, { projectId: id, type: 'project.settings', data: {} });
    return p.config;
  });

  // Bindings (section 7.2) ------------------------------------------------------------------------------
  async function bindLinear(project: typeof projects.$inferSelect, raw: unknown, reply: FastifyReply) {
    const body = LinearBindingBody.safeParse(raw);
    if (!body.success) return bad(reply, 'body must be { token, team_key? }');
    const cfg = parseFactoryConfig(project.config);
    const teamKey = body.data.team_key ?? cfg.bindings.linear?.team_key;
    if (!teamKey) return bad(reply, 'team_key is required (in the body or the project config)');
    const secretId = await ctx.secrets.put(`binding:${project.id}:linear:token`, body.data.token);
    const webhookSecretId = await ctx.secrets.put(
      `binding:${project.id}:linear:webhook`,
      randomBytes(24).toString('hex'),
    );
    const externalRef = { teamKey, teamId: null };
    const [b] = await ctx.db
      .insert(bindings)
      .values({
        id: newId(),
        projectId: project.id,
        provider: 'linear',
        externalRef,
        secretId,
        webhookSecretId,
        isStatusSource: cfg.bindings.status_source === 'linear' || !cfg.bindings.github,
      })
      .onConflictDoUpdate({
        target: [bindings.projectId, bindings.provider],
        set: { externalRef, secretId, webhookSecretId, status: 'pending' },
      })
      .returning();
    await ctx.queue.send('verify', { bindingId: b!.id }, { singletonKey: `verify:${b!.id}` });
    return reply.code(202).send(publicBinding(b!));
  }

  app.post('/api/projects/:id/bindings/:provider', async (req, reply) => {
    const { id, provider } = req.params as { id: string; provider: string };
    if (provider !== 'github' && provider !== 'linear')
      return bad(reply, 'provider must be github or linear', 400);
    const [project] = await ctx.db.select().from(projects).where(eq(projects.id, id));
    if (!project) return bad(reply, 'project not found', 404);
    if (provider === 'linear') return bindLinear(project, req.body, reply);
    const body = GithubBindingBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { token, owner?, repo?, project_number? }');
    const cfg = parseFactoryConfig(project.config);
    const owner = body.data.owner ?? cfg.bindings.github?.owner;
    const repo = body.data.repo ?? cfg.bindings.github?.repo;
    if (!owner || !repo) return bad(reply, 'owner and repo are required (in the body or the project config)');
    const secretId = await ctx.secrets.put(`binding:${id}:github:token`, body.data.token);
    const webhookSecretId = await ctx.secrets.put(
      `binding:${id}:github:webhook`,
      randomBytes(24).toString('hex'),
    );
    const externalRef = {
      owner,
      repo,
      projectNumber: body.data.project_number ?? cfg.bindings.github?.project_number ?? null,
    };
    const [b] = await ctx.db
      .insert(bindings)
      .values({
        id: newId(),
        projectId: id,
        provider: 'github',
        externalRef,
        secretId,
        webhookSecretId,
        isStatusSource: cfg.bindings.status_source === 'github',
      })
      .onConflictDoUpdate({
        target: [bindings.projectId, bindings.provider],
        set: { externalRef, secretId, webhookSecretId, status: 'pending' },
      })
      .returning();
    await ctx.queue.send('verify', { bindingId: b!.id }, { singletonKey: `verify:${b!.id}` });
    return reply.code(202).send(publicBinding(b!));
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

  app.get('/api/projects/:id/work-items', async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { state?: string; source?: string };
    const conds = [eq(workItems.projectId, id)];
    if (q.state)
      conds.push(inArray(workItems.state, q.state.split(',') as Array<typeof workItems.$inferSelect.state>));
    if (q.source === 'github' || q.source === 'linear') conds.push(eq(workItems.provider, q.source));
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
    };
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

  // Live events (section 13.2) ----------------------------------------------------------------------------
  app.get('/api/stream', async (req, reply) => {
    const q = req.query as { project?: string };
    const lastId = Number(req.headers['last-event-id'] ?? (req.query as { since?: string }).since ?? 0) || 0;
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let cursor = lastId;
    if (!cursor) {
      const [latest] = await ctx.db.select({ id: events.id }).from(events).orderBy(desc(events.id)).limit(1);
      cursor = latest?.id ?? 0;
    }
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
        for (const e of rows) {
          reply.raw.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
          cursor = e.id;
        }
      } finally {
        pumping = false;
      }
    };
    deps.listeners.add(pump);
    const heartbeat = setInterval(() => {
      reply.raw.write(': ping\n\n');
      void pump();
    }, 15_000);
    req.raw.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      deps.listeners.delete(pump);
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

function publicBinding(b: typeof bindings.$inferSelect) {
  const { secretId: _s, webhookSecretId: _w, ...rest } = b;
  return rest;
}
