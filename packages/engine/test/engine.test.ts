import { events, type Database, newId, plans, projects, tasks, workItems } from '@factory/db';
import { eq } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type EffectSink, Engine } from '../src/engine';

let database: Database;
const calls: Array<{ kind: 'wi' | 'task'; effects: string[] }> = [];
const sink: EffectSink = {
  async workItem(_tx, a) {
    calls.push({ kind: 'wi', effects: a.effects.map((e) => e.type) });
  },
  async task(_tx, a) {
    calls.push({ kind: 'task', effects: a.effects.map((e) => e.type) });
  },
};
let engine: Engine;

beforeAll(async () => {
  database = await resetTestDb();
  engine = new Engine(database.pool, sink);
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  calls.length = 0;
});

async function seed(state: 'received' | 'in_progress' = 'received') {
  const projectId = newId();
  await database.db
    .insert(projects)
    .values({ id: projectId, slug: `p${projectId.slice(-6)}`, name: 'p', config: {} });
  const wiId = newId();
  await database.db.insert(workItems).values({
    id: wiId,
    projectId,
    provider: 'github',
    externalId: '1',
    externalKey: 'GH #1',
    url: 'u',
    title: 't',
    body: 'b',
    author: 'a',
    budgetUsd: '15',
    state,
  });
  return { projectId, wiId };
}

async function seedPlan(wiId: string, specs: Array<{ key: string; deps?: string[] }>) {
  const planId = newId();
  await database.db.insert(plans).values({ id: planId, workItemId: wiId, version: 1, body: {} });
  const ids: Record<string, string> = {};
  for (const s of specs) {
    ids[s.key] = newId();
    await database.db.insert(tasks).values({
      id: ids[s.key]!,
      workItemId: wiId,
      planId,
      key: s.key,
      title: s.key,
      roleId: 'backend',
      roleVersion: 1,
      harness: 'claude_code',
      dependsOn: s.deps ?? [],
      acceptance: [],
      maxCycles: 3,
    });
  }
  return { planId, ids };
}

const state = async (id: string) =>
  (await database.db.select().from(tasks).where(eq(tasks.id, id)))[0]!.state;
const wiState = async (id: string) =>
  (await database.db.select().from(workItems).where(eq(workItems.id, id)))[0]!.state;

describe('Engine', () => {
  it('moves a work item, writes an events row and calls the sink', async () => {
    const { wiId } = await seed();
    const r = await engine.workItem(wiId, { type: 'intake.accepted' });
    expect(r).toMatchObject({ from: 'received', to: 'triaging' });
    const ev = await database.db.select().from(events).where(eq(events.workItemId, wiId));
    expect(ev.map((e) => [e.type, e.data])).toEqual([
      ['work_item.state', { from: 'received', to: 'triaging', event: 'intake.accepted' }],
    ]);
    expect(calls).toEqual([{ kind: 'wi', effects: ['judge', 'comment', 'status.sync'] }]);
  });

  it('asks clarifying questions once: after a reply, low readiness goes to planning (0018)', async () => {
    const { wiId } = await seed();
    const routed = {
      type: 'triage.routed',
      route: 'auto',
      kind: 'feature',
      readiness: 2,
      duplicateOf: null,
      reason: 'vague',
    } as const;
    await engine.workItem(wiId, { type: 'intake.accepted' });
    expect(await engine.workItem(wiId, routed)).toMatchObject({ to: 'needs_info' });
    await engine.workItem(wiId, { type: 'comment.added', authorIsBot: false });
    expect(await engine.workItem(wiId, routed)).toMatchObject({ from: 'triaging', to: 'planning' });
  });

  it('counts an expired wait as the answered round: triage plans instead of asking again (0060)', async () => {
    const { wiId } = await seed();
    const routed = {
      type: 'triage.routed',
      route: 'auto',
      kind: 'feature',
      readiness: 1,
      duplicateOf: null,
      reason: 'vague',
    } as const;
    await engine.workItem(wiId, { type: 'intake.accepted' });
    expect(await engine.workItem(wiId, routed)).toMatchObject({ to: 'needs_info' });
    expect(await engine.workItem(wiId, { type: 'wait.expired' })).toMatchObject({ to: 'triaging' });
    expect(await engine.workItem(wiId, routed)).toMatchObject({ from: 'triaging', to: 'planning' });
  });

  it('ignores events that do not apply, without writing anything', async () => {
    const { wiId } = await seed();
    expect(await engine.workItem(wiId, { type: 'pr.ready' })).toBeNull();
    expect(await database.db.select().from(events)).toEqual([]);
  });

  it('rolls back the state change when the sink fails', async () => {
    const { wiId } = await seed();
    const failing = new Engine(database.pool, {
      ...sink,
      async workItem() {
        throw new Error('sink down');
      },
    });
    await expect(failing.workItem(wiId, { type: 'intake.accepted' })).rejects.toThrow('sink down');
    expect(await wiState(wiId)).toBe('received');
    expect(await database.db.select().from(events)).toEqual([]);
  });

  it('promotes only tasks whose dependencies are all accepted', async () => {
    const { wiId } = await seed('in_progress');
    const { planId, ids } = await seedPlan(wiId, [
      { key: 'api' },
      { key: 'be', deps: ['api'] },
      { key: 'fe', deps: ['api'] },
      { key: 'qa', deps: ['be', 'fe'] },
    ]);
    expect(await engine.promoteReady(planId)).toBe(1);
    expect(await state(ids.api!)).toBe('ready');
    expect(await state(ids.be!)).toBe('pending');

    // Drive api to accepted: ready → running → checking → deciding → accepted, which unblocks be and fe.
    await engine.task(ids.api!, { type: 'slot.acquired' });
    await engine.task(ids.api!, { type: 'run.succeeded' });
    await engine.task(ids.api!, { type: 'checks.done' });
    await engine.task(ids.api!, { type: 'act', action: 'accept', reason: 'ok' });
    expect(await state(ids.be!)).toBe('ready');
    expect(await state(ids.fe!)).toBe('ready');
    expect(await state(ids.qa!)).toBe('pending');
  });

  it('F1 reopens the owner, holds its unstarted dependents, and the reporter waits for it (0028)', async () => {
    const { wiId } = await seed('in_progress');
    const { planId, ids } = await seedPlan(wiId, [
      { key: 'be' },
      { key: 'docs', deps: ['be'] },
      { key: 'rv' },
    ]);
    const accept = async (id: string) => {
      for (const e of [
        { type: 'slot.acquired' },
        { type: 'run.succeeded' },
        { type: 'checks.done' },
      ] as const)
        await engine.task(id, e);
      await engine.task(id, { type: 'act', action: 'accept', reason: 'ok' });
    };
    await engine.promoteReady(planId);
    await accept(ids.be!);
    expect(await state(ids.docs!)).toBe('ready');
    for (const e of [{ type: 'slot.acquired' }, { type: 'run.succeeded' }, { type: 'checks.done' }] as const)
      await engine.task(ids.rv!, e);

    await engine.task(ids.be!, { type: 'findings.reopen' });
    await engine.task(ids.rv!, { type: 'act', action: 'recheck', reason: 'r', owners: ['be'] });
    const row = async (id: string) => (await database.db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
    expect(await row(ids.be!)).toMatchObject({ state: 'ready', cycle: 2, maxCycles: 4 });
    expect(await state(ids.docs!)).toBe('pending');
    expect(await row(ids.rv!)).toMatchObject({ state: 'pending', cycle: 2, maxCycles: 4, dependsOn: ['be'] });

    // When be is accepted again, its dependents and the reporter start; the work item is not settled before.
    await accept(ids.be!);
    expect(await state(ids.docs!)).toBe('ready');
    expect(await state(ids.rv!)).toBe('ready');
    expect(await wiState(wiId)).toBe('in_progress');
  });

  it('settles the work item when the last task is accepted', async () => {
    const { wiId } = await seed('in_progress');
    const { planId, ids } = await seedPlan(wiId, [{ key: 'be' }]);
    await engine.promoteReady(planId);
    for (const e of [{ type: 'slot.acquired' }, { type: 'run.succeeded' }, { type: 'checks.done' }] as const)
      await engine.task(ids.be!, e);
    await engine.task(ids.be!, { type: 'act', action: 'accept', reason: 'ok' });
    expect(await wiState(wiId)).toBe('accepting');
  });

  it('escalates the work item when a task escalates, and retry restores both', async () => {
    const { wiId } = await seed('in_progress');
    const { planId, ids } = await seedPlan(wiId, [{ key: 'be' }]);
    await engine.promoteReady(planId);
    await engine.task(ids.be!, { type: 'slot.acquired' });
    await engine.task(ids.be!, { type: 'run.failed', error: 'x' });
    await engine.task(ids.be!, { type: 'act', action: 'escalate', reason: 'stuck' });
    expect(await wiState(wiId)).toBe('escalated');
    await engine.workItem(wiId, { type: 'command.retry', hasWriteAccess: true });
    expect(await wiState(wiId)).toBe('in_progress');
    await engine.task(ids.be!, { type: 'command.retry' });
    expect(await state(ids.be!)).toBe('ready');
  });

  it('a task replan sends the work item to replanning', async () => {
    const { wiId } = await seed('in_progress');
    const { planId, ids } = await seedPlan(wiId, [{ key: 'be' }]);
    await engine.promoteReady(planId);
    await engine.task(ids.be!, { type: 'slot.acquired' });
    await engine.task(ids.be!, { type: 'run.succeeded' });
    await engine.task(ids.be!, { type: 'checks.done' });
    await engine.task(ids.be!, { type: 'act', action: 'replan', reason: 'wrong plan' });
    expect(await wiState(wiId)).toBe('replanning');
  });

  it('two concurrent transitions apply once', async () => {
    const { wiId } = await seed();
    const r = await Promise.all([
      engine.workItem(wiId, { type: 'intake.accepted' }),
      engine.workItem(wiId, { type: 'intake.accepted' }),
    ]);
    expect(r.filter(Boolean)).toHaveLength(1);
    expect((await database.db.select().from(events)).length).toBe(1);
  });
});
