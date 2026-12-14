import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  events,
  timers,
  and,
  appendEvent,
  asc,
  channelMessages,
  desc,
  eq,
  inArray,
  newId,
  notInArray,
  preferences,
  projects,
  roleVersions,
  roles,
  sql,
  tasks,
  withTx,
  workItems,
} from '@factory/db';
import { TERMINAL_WORK_STATES, WAITING_ON_PERSON } from '@factory/engine';
import { claudeSettingsFiles, claudeSettingsRules, isToolRule } from '@factory/harness';
import { loadCatalog } from '@factory/jev';
import {
  availableSkills,
  createDraft,
  loadMcpServers,
  parseRoleSpec,
  publishVersion,
} from '@factory/registry';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { stringify } from 'yaml';
import { z } from 'zod';
// Section 13.1: the console's reads beyond the work-item routes (metrics, events, harnesses, the registry) and the
// role editing flow (draft, discard, test run, publish, export).
import { syncClaudeAgents } from '../agent-files';
import { pendingApprovals } from '../approvals';
import { type AppContext, configOf } from '../context';
import { PROACTIVE, type ProactiveFeature, noiseReport, proactiveRecord, resumeProactive } from '../noise';
import { restorePreference } from '../preference-review';
import { forgetPreference } from '../preferences';
import { spendToday } from '../spend';
import { allowTool, dismissTool, pendingToolRequests } from '../tool-requests';
import { registerAgentResources, withAgentResources } from './agent-resources';

export const openItem = notInArray(workItems.state, [...TERMINAL_WORK_STATES]);
const HARNESSES = ['claude_code', 'codex'] as const;

function bad(reply: FastifyReply, error: string, code = 400) {
  return reply.code(code).send({ error });
}

export type BoardCard = {
  stage: 'Triage' | 'Plan' | 'Do' | 'Check' | 'Act' | null;
  agents: string;
  cycle: number;
  live: boolean;
  flag: string | null;
  tone: 'warn' | 'fail' | 'run' | 'idle' | null;
};

const STAGE_OF: Record<string, BoardCard['stage']> = {
  received: 'Triage',
  triaging: 'Triage',
  needs_info: 'Triage',
  awaiting_human: 'Triage',
  planning: 'Plan',
  replanning: 'Plan',
  in_progress: 'Do',
  accepting: 'Act',
  awaiting_approval: 'Act',
  escalated: 'Act',
};

function stageOf(state: string, running: boolean, checking: boolean) {
  if (state === 'in_progress' && !running && checking) return 'Check';
  return STAGE_OF[state] ?? null;
}

const HARNESS_NAME = { claude_code: 'Claude Code', codex: 'Codex' } as const;

/** Monitor board fields for open work items (stage by PDCA phase, who is working, and why it may be stuck). */
export async function boardCards(
  ctx: AppContext,
  items: Array<Pick<typeof workItems.$inferSelect, 'id' | 'state' | 'pausedFrom' | 'riskFlags'>>,
): Promise<Map<string, BoardCard>> {
  const open = items.filter((i) => !TERMINAL_WORK_STATES.has(i.state));
  const out = new Map<string, BoardCard>();
  if (!open.length) return out;
  const rows = await ctx.db
    .select({
      workItemId: tasks.workItemId,
      state: tasks.state,
      roleId: tasks.roleId,
      harness: tasks.harness,
      cycle: tasks.cycle,
    })
    .from(tasks)
    .where(
      and(
        inArray(
          tasks.workItemId,
          open.map((i) => i.id),
        ),
        sql`${tasks.state} not in ('superseded')`,
      ),
    );
  const names = new Map(
    (
      await ctx.db
        .select({ id: roles.id, spec: roleVersions.spec })
        .from(roles)
        .innerJoin(
          roleVersions,
          and(eq(roleVersions.roleId, roles.id), eq(roleVersions.version, roles.currentVersion)),
        )
    ).map((r) => [r.id, (r.spec as { name: string }).name]),
  );
  const reasons = await ctx.db.execute<{ work_item_id: string; reason: string | null }>(sql`
    select distinct on (work_item_id) work_item_id, data->>'reason' as reason from events
    where type = 'attention.changed' and work_item_id in (${sql.join(
      open.map((i) => sql`${i.id}`),
      sql`, `,
    )}) order by work_item_id, id desc`);
  const reasonOf = new Map(reasons.rows.map((r) => [r.work_item_id, r.reason]));
  // Docs/decisions/0083: until when, and why, a task waits.
  const waits = new Map(
    (
      await ctx.db
        .select({ workItemId: timers.workItemId, fireAt: timers.fireAt, reason: timers.reason })
        .from(timers)
        .where(
          and(
            eq(timers.status, 'pending'),
            inArray(
              timers.workItemId,
              open.map((i) => i.id),
            ),
          ),
        )
        .orderBy(asc(timers.fireAt))
    )
      .reverse()
      .map((w) => [w.workItemId, w]),
  );
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = grouped.get(row.workItemId);
    if (group) group.push(row);
    else grouped.set(row.workItemId, [row]);
  }
  for (const i of open) {
    const mine = grouped.get(i.id) ?? [];
    const running = mine.filter((t) => t.state === 'running');
    const checking = mine.filter((t) => t.state === 'checking' || t.state === 'deciding');
    const state = i.state === 'paused' ? (i.pausedFrom ?? 'in_progress') : i.state;
    const stage = stageOf(state, !!running.length, !!checking.length);
    const cycle = Math.max(1, ...mine.map((t) => t.cycle));
    const active = running.length ? running : checking;
    let agents = active
      .map((t) => `${names.get(t.roleId) ?? t.roleId} · ${HARNESS_NAME[t.harness]}`)
      .join(', ');
    if (!agents)
      agents =
        state === 'triaging'
          ? 'Jev triage'
          : state === 'planning' || state === 'replanning'
            ? 'Supervisor · Claude Code'
            : state === 'accepting'
              ? 'Integration checks'
              : 'Waiting';
    let flag: string | null = null;
    let tone: BoardCard['tone'] = null;
    const reason = reasonOf.get(i.id) ?? null;
    if (i.state === 'paused') [flag, tone] = ['Paused', 'idle'];
    else if (i.state === 'escalated') [flag, tone] = [`Escalated · ${reason ?? 'needs a decision'}`, 'fail'];
    else if (i.state === 'awaiting_approval') [flag, tone] = ['Awaiting your approval', 'run'];
    else if (i.state === 'awaiting_human') [flag, tone] = [reason ?? 'Choose a type', 'warn'];
    else if (i.state === 'needs_info') [flag, tone] = ['Needs info from the author', 'warn'];
    // Docs/decisions/0080: a task holds a call for a person.
    else if (mine.some((t) => t.state === 'held')) [flag, tone] = ['A step waits for your approval', 'warn'];
    else if (mine.some((t) => t.state === 'waiting')) {
      const w = waits.get(i.id);
      [flag, tone] = [
        w
          ? `Waits until ${w.fireAt.toISOString().slice(11, 16)} UTC · ${w.reason}`
          : 'A task waits on a timer',
        'idle',
      ];
    } else if (running.some((t) => t.cycle > 1)) [flag, tone] = [`Rework · cycle ${cycle}`, 'warn'];
    else if (i.riskFlags.length)
      [flag, tone] = [`Risk flag: ${i.riskFlags.join(', ').replace(/_/g, ' ')}`, 'warn'];
    out.set(i.id, {
      stage,
      agents,
      cycle,
      live: running.length > 0 || state === 'triaging' || state === 'planning',
      flag,
      tone,
    });
  }
  return out;
}

const DraftBody = z.object({
  spec: z.record(z.string(), z.unknown()),
  prompt: z.string(),
  note: z.string().default(''),
});
const TestRunBody = z.object({ projectId: z.string().uuid(), task: z.string().nullable().default(null) });

export function registerConsoleApi(app: FastifyInstance, ctx: AppContext): void {
  // KPI tiles and role outcome metrics (13.1) ----------------------------------------------------------------
  app.get('/api/metrics', async (req, reply) => {
    const q = req.query as { project?: string; days?: string };
    const days = Math.min(90, Math.max(1, Number(q.days ?? 7) || 7));
    const [project] = q.project
      ? await ctx.db.select().from(projects).where(eq(projects.id, q.project))
      : await ctx.db.select().from(projects).orderBy(asc(projects.createdAt)).limit(1);
    if (!project) return bad(reply, 'no project', 404);
    const config = configOf(project);
    const since = new Date(Date.now() - days * 86_400_000);
    const open = await ctx.db
      .select({
        state: workItems.state,
        pausedFrom: workItems.pausedFrom,
        running: sql<boolean>`bool_or(${tasks.state} = 'running')`,
        checking: sql<boolean>`bool_or(${tasks.state} in ('checking','deciding'))`,
      })
      .from(workItems)
      .leftJoin(
        tasks,
        and(eq(tasks.workItemId, workItems.id), inArray(tasks.state, ['running', 'checking', 'deciding'])),
      )
      .where(and(eq(workItems.projectId, project.id), openItem))
      .groupBy(workItems.id);
    const stages = open.map((i) =>
      stageOf(i.state === 'paused' ? (i.pausedFrom ?? 'in_progress') : i.state, i.running, i.checking),
    );
    const running = await ctx.db.execute<{ harness: string; n: number }>(sql`
      select r.harness, count(*)::int as n from runs r join work_items w on w.id = r.work_item_id
      where r.status = 'running' and w.project_id = ${project.id} group by r.harness`);
    const runningBy = Object.fromEntries(running.rows.map((r) => [r.harness, r.n]));
    const waiting = open.filter((i) => WAITING_ON_PERSON.has(i.state as never));
    const settled = await ctx.db.execute<{
      role_id: string;
      settled: number;
      first: number;
      cycles: number;
    }>(sql`
      select t.role_id, count(*)::int as settled,
        count(*) filter (where t.state = 'accepted' and t.cycle = 1)::int as first,
        coalesce(avg(t.cycle), 0)::float as cycles
      from tasks t join work_items w on w.id = t.work_item_id
      where w.project_id = ${project.id} and t.state in ('accepted', 'failed') and t.updated_at >= ${since}
      group by t.role_id order by t.role_id`);
    const cost = await ctx.db.execute<{ role_id: string; usd: number }>(sql`
      select r.role_id, coalesce(sum((r.usage->>'cost_usd')::numeric), 0)::float as usd
      from runs r join work_items w on w.id = r.work_item_id
      where w.project_id = ${project.id} and r.created_at >= ${since} group by r.role_id`);
    const costOf = new Map(cost.rows.map((r) => [r.role_id, r.usd]));
    const jev = await ctx.db.execute<{ n: number; fallbacks: number; p50: number | null }>(sql`
      select count(*)::int as n, count(*) filter (where source = 'llm_fallback')::int as fallbacks,
        percentile_cont(0.5) within group (order by latency_ms) filter (where source = 'jev') as p50
      from judgments where project_id = ${project.id} and created_at >= date_trunc('day', now())`);
    const totalSettled = settled.rows.reduce((a, r) => a + r.settled, 0);
    const totalFirst = settled.rows.reduce((a, r) => a + r.first, 0);
    return {
      project: { id: project.id, slug: project.slug, name: project.name },
      days,
      activeItems: open.length,
      stages: new Set(stages.filter(Boolean)).size,
      agents: Object.fromEntries(
        HARNESSES.map((h) => [
          h,
          {
            running: runningBy[h] ?? 0,
            slots: config.harnesses[h].slots,
            version: ctx.harnessVersions[h] ?? null,
          },
        ]),
      ),
      awaiting: {
        total: waiting.length,
        approvals: waiting.filter((i) => i.state === 'awaiting_approval').length,
        decisions: waiting.filter((i) => i.state !== 'awaiting_approval').length,
      },
      spendToday: await spendToday(ctx.db, project.id, config.project.timezone),
      dailyCap: config.budgets.daily_usd,
      firstPass: {
        accepted: totalFirst,
        total: totalSettled,
        pct: totalSettled ? totalFirst / totalSettled : null,
      },
      jev: {
        today: jev.rows[0]?.n ?? 0,
        fallbacks: jev.rows[0]?.fallbacks ?? 0,
        p50Ms: jev.rows[0]?.p50 ?? null,
      },
      intakePaused: config.policies.intake_paused,
      roles: settled.rows.map((r) => ({
        id: r.role_id,
        settled: r.settled,
        firstPassPct: r.settled ? r.first / r.settled : null,
        avgCycles: r.cycles,
        costUsd: costOf.get(r.role_id) ?? 0,
      })),
    };
  });

  // Recent events for the Monitor's first paint; the stream carries the rest.
  app.get('/api/events', async (req) => {
    const q = req.query as {
      project?: string;
      limit?: string;
      work_item?: string;
      run?: string;
      type?: string;
    };
    const conds = [];
    if (q.project) conds.push(eq(events.projectId, q.project));
    if (q.work_item) conds.push(eq(events.workItemId, q.work_item));
    if (q.run) conds.push(eq(events.runId, q.run));
    if (q.type) conds.push(eq(events.type, q.type));
    const rows = await ctx.db
      .select({ e: events, key: workItems.externalKey })
      .from(events)
      .leftJoin(workItems, eq(workItems.id, events.workItemId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(events.id))
      .limit(Math.min(500, Number(q.limit ?? 30) || 30));
    return rows.map((r) => ({ ...r.e, key: r.key }));
  });

  app.get('/api/harnesses', async (req) => {
    const q = req.query as { project?: string };
    const [project] = q.project ? await ctx.db.select().from(projects).where(eq(projects.id, q.project)) : [];
    const config = project ? configOf(project) : null;
    const running = await ctx.db.execute<{ harness: string; n: number }>(
      sql`select harness, count(*)::int as n from runs where status = 'running' group by harness`,
    );
    return HARNESSES.map((h) => ({
      kind: h,
      version: ctx.harnessVersions[h] ?? null,
      pinned: config?.harnesses[h].pinned_version ?? null,
      slots: config?.harnesses[h].slots ?? null,
      running: running.rows.find((r) => r.harness === h)?.n ?? 0,
      available: config ? ctx.harnessAvailable(h, config) : Boolean(ctx.harnessVersions[h]),
    }));
  });

  // Registry (section 9) --------------------------------------------------------------------------------------
  app.get('/api/roles', async () => {
    const all = await ctx.db.select().from(roles).where(eq(roles.archived, false)).orderBy(asc(roles.id));
    const versions = await ctx.db
      .select()
      .from(roleVersions)
      .orderBy(asc(roleVersions.roleId), desc(roleVersions.version));
    return all.map((r) => {
      const mine = versions.filter((v) => v.roleId === r.id);
      const current = mine.find((v) => v.version === r.currentVersion) ?? null;
      const draft = mine.find((v) => !v.published && v.version > r.currentVersion) ?? null;
      return { id: r.id, currentVersion: r.currentVersion, current, draft, versions: mine.length };
    });
  });

  app.get('/api/roles/:id/versions', async (req) => {
    const id = (req.params as { id: string }).id;
    const rows = await ctx.db
      .select()
      .from(roleVersions)
      .where(eq(roleVersions.roleId, id))
      .orderBy(desc(roleVersions.version));
    const metric = await ctx.db.execute<{ v: number; settled: number; first: number }>(sql`
      select role_version as v, count(*)::int as settled,
        count(*) filter (where state = 'accepted' and cycle = 1)::int as first
      from tasks where role_id = ${id} and state in ('accepted', 'failed') group by role_version`);
    const byV = new Map(metric.rows.map((m) => [m.v, m]));
    return rows.map((r) => {
      const m = byV.get(r.version);
      return { ...r, settled: m?.settled ?? 0, firstPassPct: m?.settled ? m.first / m.settled : null };
    });
  });

  /** Save a draft: edits the open draft in place, or opens a new one after the current version. */
  app.post('/api/roles/:id/versions', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = DraftBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { spec, prompt, note? }');
    let spec: ReturnType<typeof parseRoleSpec>;
    try {
      spec = parseRoleSpec({ ...body.data.spec, id });
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
    const result = await withAgentResources(ctx, async (db) => {
      const configDir = ctx.registry.configDir;
      if (spec.skills.length) {
        const skills = availableSkills(configDir, spec.harness);
        for (const s of spec.skills) if (!skills.has(s)) return { error: `unknown skill ${s}` };
      }
      if (spec.mcp_servers.length) {
        const mcp = loadMcpServers(configDir);
        for (const m of spec.mcp_servers) if (!mcp.has(m)) return { error: `unknown MCP server ${m}` };
      }
      const [latest] = await db
        .select()
        .from(roleVersions)
        .where(eq(roleVersions.roleId, id))
        .orderBy(desc(roleVersions.version))
        .limit(1);
      if (latest && !latest.published) {
        const [row] = await db
          .update(roleVersions)
          .set({ spec, prompt: body.data.prompt, note: body.data.note || latest.note })
          .where(and(eq(roleVersions.roleId, id), eq(roleVersions.version, latest.version)))
          .returning();
        return { status: 200, row };
      }
      const row = await createDraft(db, id, {
        spec,
        prompt: body.data.prompt,
        note: body.data.note,
        createdBy: 'console',
      });
      return { status: 201, row };
    });
    return result.error ? bad(reply, result.error) : reply.code(result.status!).send(result.row);
  });

  app.delete('/api/roles/:id/versions/:v', async (req, reply) => {
    const { id, v } = req.params as { id: string; v: string };
    const deleted = await ctx.db
      .delete(roleVersions)
      .where(
        and(
          eq(roleVersions.roleId, id),
          eq(roleVersions.version, Number(v)),
          eq(roleVersions.published, false),
        ),
      )
      .returning();
    return deleted.length ? { discarded: true } : bad(reply, 'no draft with that version', 404);
  });

  app.post('/api/roles/:id/versions/:v/publish', async (req, reply) => {
    const { id, v } = req.params as { id: string; v: string };
    try {
      await withAgentResources(ctx, (db) => publishVersion(db, id, Number(v)));
    } catch (err) {
      return bad(reply, (err as Error).message, 404);
    }
    await syncClaudeAgents(ctx);
    // Docs/decisions/0066: work in progress learns that its role changed (roles are shared by every project).
    for (const p of await ctx.db.select({ id: projects.id }).from(projects))
      await appendEvent(ctx.db, {
        projectId: p.id,
        type: 'role.published',
        data: { role: id, version: Number(v) },
      });
    return { published: Number(v) };
  });

  app.post('/api/roles/:id/versions/:v/test-run', async (req, reply) => {
    const { id, v } = req.params as { id: string; v: string };
    const body = TestRunBody.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { projectId, task? }');
    const testId = newId();
    await ctx.queue.send(
      'role-test',
      { testId, projectId: body.data.projectId, roleId: id, version: Number(v), task: body.data.task },
      { singletonKey: `role-test:${testId}` },
    );
    return reply.code(202).send({ testId });
  });

  app.get('/api/roles/:id/test-runs', async (req) => {
    const id = (req.params as { id: string }).id;
    return ctx.db
      .select()
      .from(events)
      .where(and(eq(events.type, 'role.test_run'), sql`${events.data}->>'role' = ${id}`))
      .orderBy(desc(events.id))
      .limit(10);
  });

  // Refused tool calls waiting for a person (docs/decisions/0037) ----------------------------------------------
  // Docs/decisions/0048: the project's preferences, active and retired, newest first.
  app.get('/api/projects/:id/preferences', async (req) => {
    const id = (req.params as { id: string }).id;
    return ctx.db
      .select()
      .from(preferences)
      .where(eq(preferences.projectId, id))
      .orderBy(desc(preferences.number));
  });

  app.post('/api/projects/:id/preferences/:number/forget', async (req, reply) => {
    const { id, number } = req.params as { id: string; number: string };
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1) return bad(reply, 'number must be a positive integer');
    const actor = (req.body as { actor?: string } | undefined)?.actor ?? 'console';
    const reason = await withTx(ctx.database.pool, (tx) =>
      forgetPreference(tx, { projectId: id, workItemId: null, number: n, actor }),
    );
    if (reason) return bad(reply, reason, 404);
    ctx.notify();
    return { forgotten: n };
  });

  // Docs/decisions/0084: how loud the factory was, and whether its proactive features are still wanted.
  app.get('/api/projects/:id/noise', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const days = Math.min(90, Math.max(1, Number((req.query as { days?: string }).days) || 7));
    const [project] = await ctx.db.select().from(projects).where(eq(projects.id, id));
    if (!project) return bad(reply, 'no project', 404);
    return noiseReport(ctx.db, { id, config: configOf(project) }, days);
  });

  app.post('/api/projects/:id/proactive/:feature/resume', async (req, reply) => {
    const { id, feature } = req.params as { id: string; feature: string };
    if (!(PROACTIVE as readonly string[]).includes(feature))
      return bad(reply, `feature must be one of ${PROACTIVE.join(', ')}`);
    const [project] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.id, id));
    if (!project) return bad(reply, 'no project', 404);
    // Resume starts the record over; a feature that is not quiet keeps its record.
    if (!(await proactiveRecord(ctx.db, id, feature as ProactiveFeature)).quiet)
      return bad(reply, `${feature} is not quiet`, 409);
    const actor = (req.body as { actor?: string } | undefined)?.actor ?? 'console';
    await resumeProactive(ctx.db, id, feature as ProactiveFeature, actor);
    ctx.notify();
    return { resumed: feature };
  });

  // Docs/decisions/0082: Restore undoes a forget or a review's merge or supersede.
  app.post('/api/projects/:id/preferences/:number/restore', async (req, reply) => {
    const { id, number } = req.params as { id: string; number: string };
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1) return bad(reply, 'number must be a positive integer');
    const actor = (req.body as { actor?: string } | undefined)?.actor ?? 'console';
    const reason = await withTx(ctx.database.pool, (tx) =>
      restorePreference(tx, { projectId: id, workItemId: null, number: n, actor }),
    );
    if (reason) return bad(reply, reason, 404);
    ctx.notify();
    return { restored: n };
  });

  // Docs/decisions/0054: every message the factory sent or received on a chat channel, newest first, in one ledger.
  app.get('/api/projects/:id/channel-messages', async (req) => {
    const id = (req.params as { id: string }).id;
    const q = req.query as { workItem?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    return ctx.db
      .select()
      .from(channelMessages)
      .where(
        q.workItem
          ? and(eq(channelMessages.projectId, id), eq(channelMessages.workItemId, q.workItem))
          : eq(channelMessages.projectId, id),
      )
      .orderBy(desc(channelMessages.createdAt))
      .limit(limit);
  });

  app.get('/api/tool-requests', async (req, reply) => {
    const id = (req.query as { project?: string }).project;
    if (!id) return bad(reply, 'project is required');
    const [project] = await ctx.db.select().from(projects).where(eq(projects.id, id));
    if (!project) return bad(reply, 'no such project', 404);
    const repoDir = (await ctx.workspace(project)).repoDir;
    return pendingToolRequests(ctx.db, id, claudeSettingsRules(claudeSettingsFiles(repoDir)));
  });

  // Docs/decisions/0080: calls held for a person. Deciding is a command (`allow` / `deny`) on the work item.
  app.get('/api/tool-approvals', async (req, reply) => {
    const id = (req.query as { project?: string }).project;
    if (!id) return bad(reply, 'project is required');
    return pendingApprovals(ctx.db, id);
  });

  const ToolDecision = z.object({ projectId: z.string().uuid(), rule: z.string().refine(isToolRule) });

  app.post('/api/roles/:id/allow-tool', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = ToolDecision.safeParse(req.body);
    if (!body.success)
      return bad(reply, 'body must be { projectId, rule } with a rule like Bash(npm install:*)');
    try {
      const r = await allowTool(ctx.db, {
        projectId: body.data.projectId,
        roleId: id,
        rule: body.data.rule.trim(),
      });
      await syncClaudeAgents(ctx);
      ctx.notify();
      return r;
    } catch (err) {
      return bad(reply, (err as Error).message, 404);
    }
  });

  app.post('/api/roles/:id/dismiss-tool', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = ToolDecision.safeParse(req.body);
    if (!body.success) return bad(reply, 'body must be { projectId, rule }');
    await dismissTool(ctx.db, { projectId: body.data.projectId, roleId: id, rule: body.data.rule.trim() });
    ctx.notify();
    return { dismissed: true };
  });

  app.get('/api/roles/export', async () => {
    const all = await ctx.db
      .select({ id: roles.id, spec: roleVersions.spec, prompt: roleVersions.prompt })
      .from(roles)
      .innerJoin(
        roleVersions,
        and(eq(roleVersions.roleId, roles.id), eq(roleVersions.version, roles.currentVersion)),
      );
    const written: string[] = [];
    for (const r of all) {
      const dir = join(ctx.registry.configDir, 'roles', r.id);
      mkdirSync(dir, { recursive: true });
      const spec = parseRoleSpec(r.spec);
      writeFileSync(join(dir, 'role.yaml'), stringify(spec));
      writeFileSync(join(dir, spec.prompt_file), r.prompt.endsWith('\n') ? r.prompt : `${r.prompt}\n`);
      written.push(`roles/${r.id}/role.yaml`, `roles/${r.id}/${spec.prompt_file}`);
    }
    return { written };
  });

  registerAgentResources(app, ctx);

  app.get('/api/judgments/catalog', async (req) => {
    const q = req.query as { project?: string };
    const since = new Date(Date.now() - 7 * 86_400_000);
    const stats = await ctx.db.execute<{ checkpoint: string; n: number; overrides: number }>(sql`
      select checkpoint, count(*)::int as n,
        count(*) filter (where outcome->>'overridden' = 'true')::int as overrides
      from judgments where created_at >= ${since} ${q.project ? sql`and project_id = ${q.project}` : sql``}
      group by checkpoint`);
    const byCp = new Map(stats.rows.map((r) => [r.checkpoint, r]));
    return [...loadCatalog(ctx.registry.configDir).values()].map((c) => ({
      id: c.id,
      version: c.version,
      model: c.model,
      routeOn: c.route_on,
      questions: Object.entries(c.questions).map(([name, q]) => ({ name, type: q.type })),
      last7Days: byCp.get(c.id)?.n ?? 0,
      overrides: byCp.get(c.id)?.overrides ?? 0,
    }));
  });
}
