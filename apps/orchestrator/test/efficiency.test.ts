// Docs/decisions/0074–0077: check cache, usage limits on every run, slots, unchanged replans and ledger pruning.
import { events, appendEvent, eq, newId, projects, sql, workItems } from '@factory/db';
import { bareRemote } from '@factory/workspace/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCacheFor, pruneCheckCache } from '../src/check-cache';
import { RunRegistry, noteUsageLimit } from '../src/context';
import { planShape } from '../src/jobs/intake';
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
