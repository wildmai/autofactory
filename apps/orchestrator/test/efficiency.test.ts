// Docs/decisions/0074–0077: check cache, usage limits on every run, slots, unchanged replans and ledger pruning.
import {
  events,
  appendEvent,
  bindings,
  eq,
  newId,
  plans,
  projects,
  sql,
  tasks,
  trackerLinks,
  workItems,
} from '@factory/db';
import { bareRemote } from '@factory/workspace/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkCacheFor, pruneCheckCache } from '../src/check-cache';
import { RunRegistry, noteUsageLimit } from '../src/context';
import { planShape, reconcileJob } from '../src/jobs/intake';
import { tickJob } from '../src/jobs/pipeline';
import { pruneEvents } from '../src/prune';
import { runRole } from '../src/strategies/role-run';
import { type TestApp, createTestApp, skeleton } from '../src/testing';
import { type UsageLimited, isUsageLimited, loadLimits } from '../src/usage-limit';

let app: TestApp;
let projectId: string;
beforeAll(async () => {
  app = await createTestApp({ ...skeleton });
  await app.start('api');
  projectId = (
    (
      await app.request('POST', '/api/projects', {
        config: {
          project: { slug: 'eff', name: 'E', timezone: 'UTC' },
          bindings: { github: { owner: 'acme', repo: 'sandbox' }, repo_url: bareRemote() },
        },
      })
    ).json as { id: string }
  ).id;
});
afterAll(async () => {
  await app.stop();
});

it('only promotes unblocked plans and keeps monitor stages consistent with the board', async () => {
  const base = {
    projectId,
    provider: 'github' as const,
    title: 'item',
    url: '',
    author: 'alice',
    body: 'large body',
  };
  const [a, b, c] = [newId(), newId(), newId()] as const;
  const db = app.ctx.db;
  await db.insert(workItems).values(
    [a, b, c].map((id) => ({
      ...base,
      id,
      externalKey: id,
      externalId: id,
      state: id === c ? ('done' as const) : ('in_progress' as const),
    })),
  );
  const pa = newId();
  const pb = newId();
  await db.insert(plans).values([
    { id: pa, workItemId: a, version: 1, body: {} },
    { id: pb, workItemId: b, version: 1, body: {} },
  ]);
  const task = {
    title: 'task',
    roleId: 'backend',
    roleVersion: 1,
    harness: 'codex' as const,
    acceptance: [],
  };
  await db.insert(tasks).values([
    { ...task, id: newId(), workItemId: a, planId: pa, key: 'start', state: 'checking' },
    { ...task, id: newId(), workItemId: a, planId: pa, key: 'next', dependsOn: ['start'] },
    { ...task, id: newId(), workItemId: b, planId: pb, key: 'start' },
  ]);
  const promote = vi.spyOn(app.ctx.engine, 'promoteReady').mockResolvedValue(0);
  try {
    await tickJob(app.ctx);
    expect(promote.mock.calls.map(([id]) => id)).toEqual([pb]);
  } finally {
    promote.mockRestore();
  }
  const board = (await app.request('GET', `/api/projects/${projectId}/work-items?view=board`)).json as Array<{
    board: { stage: string };
  }>;
  expect(board.map((x) => x.board.stage).sort()).toEqual(['Check', 'Do']);
  expect(board[0]).not.toHaveProperty('body');
  const history = `/api/projects/${projectId}/work-items?view=history&limit=2`;
  const first = (await app.request('GET', history)).json as {
    items: Array<{ id: string }>;
    hasMore: boolean;
  };
  const second = (await app.request('GET', history + '&offset=2')).json as typeof first;
  expect(first.hasMore).toBe(true);
  expect(second.hasMore).toBe(false);
  expect([...first.items, ...second.items].map((x) => x.id).sort()).toEqual([a, b, c].sort());
  expect((await app.request('GET', history + '&q=DONE')).json).toMatchObject({ items: [{ id: c }] });
  expect((await app.request('GET', history + '&q=%25')).json).toMatchObject({ items: [] });
  expect((await app.request('GET', `/api/metrics?project=${projectId}`)).json).toMatchObject({
    activeItems: 2,
    stages: 2,
  });
});

it('bounds comment reads, uses the binding cursor and keeps it on a failed PR read', async () => {
  const db = app.ctx.db;
  const id = newId();
  const bindingId = newId();
  await db.insert(projects).values({ id, slug: 'poll', name: 'Poll', config: {} });
  await db
    .insert(bindings)
    .values({ id: bindingId, projectId: id, provider: 'github', externalRef: {}, status: 'verified' });
  const rows = Array.from({ length: 6 }, (_, n) => ({
    id: newId(),
    projectId: id,
    provider: 'github' as const,
    externalId: String(n),
    externalKey: String(n),
    state: 'paused' as const,
    title: '',
    body: '',
    url: '',
    author: 'alice',
  }));
  await db.insert(workItems).values(rows);
  await db.insert(trackerLinks).values({
    id: newId(),
    projectId: id,
    provider: 'github',
    entityId: rows[0]!.id,
    entityType: 'pr',
    externalId: '99',
    externalNumber: '99',
  });
  const cursor = '2026-01-01T00:00:00Z';
  await db.insert(events).values(
    Array.from({ length: 52 }, (_, i) => ({
      projectId: id,
      type: 'reconcile.cursor',
      data: { binding: i ? 'other' : bindingId, issues: '', comments: cursor },
    })),
  );
  let pending = 0;
  let peak = 0;
  const spy = vi.spyOn(app.tracker, 'listCommentsSince').mockImplementation(async (ref) => {
    peak = Math.max(peak, ++pending);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending--;
    if (ref === '99') throw new Error('retry');
    return [
      {
        id: ref,
        issue: ref,
        body: 'comment',
        createdAt: '2026-01-02T00:00:00Z',
        author: 'alice',
        authorIsBot: false,
      },
    ];
  });
  try {
    await reconcileJob(app.ctx, { bindingId });
    expect(peak).toBe(4);
    expect(spy).toHaveBeenCalledTimes(7);
    expect(spy.mock.calls.every(([, since]) => since === cursor)).toBe(true);
    const result = await db.execute(
      sql`select data->>'comments' as cursor from events where project_id=${id} and type='reconcile.cursor' order by id desc limit 1`,
    );
    expect(result.rows).toEqual([{ cursor }]);
  } finally {
    spy.mockRestore();
  }
});

describe('check cache (0074)', () => {
  it('keeps passes per project, tree and command, and prunes old ones', async () => {
    const cache = checkCacheFor(app.ctx.db, projectId);
    expect(await cache.get('t1', 'npm test')).toBeNull();
    await cache.put('t1', 'npm test', 'npm test passed');
    expect(await cache.get('t1', 'npm test')).toEqual({ summary: 'npm test passed' });
    expect(await cache.get('t2', 'npm test')).toBeNull();
    expect(await pruneCheckCache(app.ctx.db, new Date(Date.now() + 15 * 86_400_000))).toBe(1);
    expect(await cache.get('t1', 'npm test')).toBeNull();
  });
});

describe('usage limits (0076)', () => {
  it('no role run starts on a limited harness: it throws instead of failing the work', async () => {
    const [project] = await app.ctx.db.select().from(projects).where(eq(projects.id, projectId));
    app.ctx.usageLimitedUntil.claude_code = new Date(Date.now() + 3_600_000);
    const before = await app.ctx.db.execute(sql`select count(*)::int as n from runs`);
    const err = await runRole(app.ctx, {
      project: project!,
      item: null,
      roleId: 'supervisor',
      kind: 'supervisor',
      schema: {},
      prompt: 'x',
      label: 'triage',
    }).catch((e) => e);
    expect(isUsageLimited(err)).toBe(true);
    expect((err as UsageLimited).harness).toBe('claude_code');
    const after = await app.ctx.db.execute(sql`select count(*)::int as n from runs`);
    expect(after.rows).toEqual(before.rows);
    app.ctx.usageLimitedUntil.claude_code = undefined;
  });

  it('a noted limit survives a restart', async () => {
    const until = new Date(Date.now() + 7_200_000);
    noteUsageLimit(app.ctx, 'codex', { usageLimit: { resetsAt: until.toISOString() } });
    await new Promise((r) => setTimeout(r, 200));
    const fresh = { db: app.ctx.db, usageLimitedUntil: {} as Record<string, Date> };
    await loadLimits(fresh as never);
    expect(fresh.usageLimitedUntil.codex?.toISOString()).toBe(until.toISOString());
    app.ctx.usageLimitedUntil.codex = undefined;
  });
});

describe('slots count every agent run (0077)', () => {
  it('counts live runs that are not task runs, per harness', () => {
    const r = new RunRegistry();
    r.register('a', 'w', null, 'claude_code');
    r.register('b', 'w', 't', 'claude_code');
    r.register('checks:t', 'w', 't');
    r.register('c', 'w', null, 'codex');
    expect(r.controlRuns('claude_code')).toBe(1);
    expect(r.controlRuns('codex')).toBe(1);
    r.release('a');
    expect(r.controlRuns('claude_code')).toBe(0);
  });
});

describe('unchanged replans (0077)', () => {
  const task = {
    key: 'fe',
    role: 'frontend',
    goal: 'Edit  site/index.html',
    allowed_paths: ['site/**'],
    depends_on: [],
    acceptance: [{ id: 'AC1', text: 'has a card' }],
  };
  it('compares what runs, not wording of whitespace or order', () => {
    const a = planShape({ tasks: [task, { ...task, key: 'qa', role: 'tester' }] } as never);
    const b = planShape({
      tasks: [
        { ...task, key: 'qa', role: 'tester' },
        { ...task, goal: 'Edit site/index.html' },
      ],
    } as never);
    expect(a).toBe(b);
    expect(planShape({ tasks: [{ ...task, allowed_paths: ['site/**', 'tests/**'] }] } as never)).not.toBe(
      planShape({ tasks: [task] } as never),
    );
  });
});

describe('ledger pruning (0077)', () => {
  it('drops run logs of long-settled items and all but the newest poll cursor per binding', async () => {
    const old = newId();
    const live = newId();
    for (const [id, state] of [
      [old, 'done'],
      [live, 'in_progress'],
    ] as const)
      await app.ctx.db.insert(workItems).values({
        id,
        projectId,
        provider: 'github',
        externalId: id.slice(-12),
        externalKey: `GH #${id.slice(-6)}`,
        url: 'u',
        title: 't',
        body: '',
        author: 'a',
        labels: [],
        state,
      });
    await app.ctx.db.execute(
      sql`update work_items set updated_at = now() - interval '40 days' where id = ${old}`,
    );
    for (const w of [old, live])
      await appendEvent(app.ctx.db, { projectId, workItemId: w, type: 'run.log', data: { text: 'x' } });
    for (const n of [1, 2, 3])
      await appendEvent(app.ctx.db, { projectId, type: 'reconcile.cursor', data: { binding: 'b1', n } });
    await appendEvent(app.ctx.db, { projectId, type: 'reconcile.cursor', data: { binding: 'b2', n: 1 } });
    expect(await pruneEvents(app.ctx.db, projectId)).toBe(3);
    const left = await app.ctx.db.select().from(events).where(eq(events.projectId, projectId));
    expect(left.filter((e) => e.type === 'run.log').map((e) => e.workItemId)).toEqual([live]);
    expect(left.filter((e) => e.type === 'reconcile.cursor').map((e) => e.data)).toEqual([
      { binding: 'b1', n: 3 },
      { binding: 'b2', n: 1 },
    ]);
  });
});
