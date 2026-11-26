import { appendEvent, decisions, eq, newId, plans, projects, runs, sql, tasks, workItems } from '@factory/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releaseBudgetEscalations, retiredCostDecision } from '../src/budget-recovery';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

const decision = (over: Partial<Parameters<typeof retiredCostDecision>[0]> = {}) => ({
  rule: 'R1',
  reason: 'Budget: spent $1 of the $0 budget.',
  decidedBy: 'rule',
  status: 'succeeded',
  error: null,
  argv: [],
  ...over,
});

describe('legacy cost blocker provenance (0108)', () => {
  it('accepts only explicit retired rules with compatible run evidence', () => {
    expect(retiredCostDecision(decision())).toBe(true);
    for (const over of [
      { rule: 'R8', reason: 'Please raise the budget.' },
      { decidedBy: 'human' },
      { status: 'invalid_output' },
      { status: 'failed', error: 'permission_denied' },
      { status: 'failed', error: 'provider_budget_exceeded' },
      { denied: true },
      { rule: 'R2B', status: 'failed', error: 'run_budget_exceeded', argv: [] },
    ])
      expect(retiredCostDecision(decision(over))).toBe(false);
    expect(
      retiredCostDecision(
        decision({
          rule: 'R2B',
          status: 'failed',
          error: 'run_budget_exceeded',
          argv: ['--max-budget-usd', '1'],
        }),
      ),
    ).toBe(true);
    expect(
      retiredCostDecision(
        decision({ rule: 'C4', status: null, reason: 'The budget is used up before the checker could run.' }),
      ),
    ).toBe(true);
  });
});

let app: TestApp;
let projectId: string;
beforeAll(async () => {
  app = await createTestApp(skeleton);
  await app.ctx.queue.start();
  projectId = newId();
  await app.ctx.db.insert(projects).values({
    id: projectId,
    slug: 'cost-recovery',
    name: 'Cost recovery',
    config: { project: { slug: 'cost-recovery', name: 'Cost recovery' } },
  });
});
afterAll(async () => {
  await app.ctx.queue.stop();
  await app.ctx.database.close();
});

async function item(
  from: 'planning' | 'replanning' | 'in_progress' | 'accepting',
  source: string,
  state: 'escalated' | 'paused' | 'cancelled' = 'escalated',
) {
  const id = newId();
  await app.ctx.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: id,
    externalKey: id,
    url: 'u',
    title: 't',
    body: 'b',
    author: 'alice',
    state,
    pausedFrom: from,
    budgetUsd: '0',
    spentUsd: '5',
  });
  await appendEvent(app.ctx.db, {
    projectId,
    workItemId: id,
    type: 'work_item.state',
    data: { from, to: state, event: source },
  });
  return id;
}

async function task(
  itemId: string,
  rule: string,
  state: 'escalated' | 'accepted' | 'held' = 'escalated',
  invalid = false,
  runCycle: number | null = 1,
) {
  const planId = newId();
  const id = newId();
  await app.ctx.db.insert(plans).values({ id: planId, workItemId: itemId, version: 1, body: {} });
  await app.ctx.db.insert(tasks).values({
    id,
    workItemId: itemId,
    planId,
    key: id,
    title: 't',
    roleId: 'backend',
    roleVersion: 1,
    harness: 'claude_code',
    acceptance: [],
    state,
  });
  const runId = newId();
  await app.ctx.db.insert(runs).values({
    id: runId,
    workItemId: itemId,
    taskId: id,
    kind: 'worker',
    roleId: 'backend',
    roleVersion: 1,
    harness: 'claude_code',
    harnessVersion: 'fake',
    argv: [],
    cycle: runCycle,
    status: invalid ? 'invalid_output' : 'succeeded',
    usage: { cost_usd: 5 },
  });
  await app.ctx.db.insert(decisions).values({
    id: newId(),
    workItemId: itemId,
    taskId: id,
    cycle: 1,
    action: 'escalate',
    ruleId: rule,
    reason: 'Budget: spent $5 of $0.',
    decidedBy: 'rule',
    runId,
  });
  return id;
}

it('two recovery workers restore each phase once and redecide existing candidate evidence', async () => {
  const planning = await item('planning', 'budget.exceeded');
  const working = await item('in_progress', 'task.escalated');
  const taskId = await task(working, 'R1');
  const [currentTask] = await app.ctx.db.select().from(tasks).where(eq(tasks.id, taskId));
  const oldPlan = newId();
  const oldTask = newId();
  await app.ctx.db
    .insert(plans)
    .values({ id: oldPlan, workItemId: working, version: 2, body: {}, active: false });
  await app.ctx.db.insert(tasks).values({ ...currentTask!, id: oldTask, planId: oldPlan });
  const checking = await item('accepting', 'integration.failed');
  await app.ctx.db.insert(decisions).values({
    id: newId(),
    workItemId: checking,
    cycle: 1,
    action: 'escalate',
    ruleId: 'C4',
    reason: 'The budget is used up before the checker could run.',
    decidedBy: 'rule',
  });
  const results = await Promise.all([releaseBudgetEscalations(app.ctx), releaseBudgetEscalations(app.ctx)]);
  expect(results.flat().sort()).toEqual([planning, working, checking].sort());
  for (const [id, state] of [
    [planning, 'planning'],
    [working, 'in_progress'],
    [checking, 'accepting'],
  ]) {
    expect((await app.ctx.db.select().from(workItems).where(eq(workItems.id, id!)))[0]?.state).toBe(state);
    const events = await app.ctx.db.execute<{ n: number }>(
      sql`select count(*)::int as n from events where work_item_id=${id} and type='budget.recovered'`,
    );
    expect(events.rows[0]!.n).toBe(1);
  }
  expect((await app.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.state).toBe('deciding');
  expect((await app.ctx.db.select().from(tasks).where(eq(tasks.id, oldTask)))[0]?.state).toBe('escalated');
  const queued = await app.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from pgboss.job
    where name='act' and data->>'taskId'=${taskId}`);
  expect(queued.rows[0]!.n).toBe(1);
  expect(await releaseBudgetEscalations(app.ctx)).toEqual([]);
});

it('preserves pauses, stops, held calls, invalid reports, other decisions and missing provenance', async () => {
  const paused = await item('planning', 'budget.exceeded', 'paused');
  const stopped = await item('planning', 'budget.exceeded', 'cancelled');
  const held = await item('in_progress', 'task.escalated');
  await task(held, 'R1', 'held');
  const invalid = await item('in_progress', 'task.escalated');
  await task(invalid, 'R1', 'escalated', true);
  const question = await item('in_progress', 'task.escalated');
  await task(question, 'R8');
  const missing = await item('planning', 'command.retry');
  expect(await releaseBudgetEscalations(app.ctx)).toEqual([]);
  expect(await releaseBudgetEscalations(app.ctx)).toEqual([]);
  const reviews = await app.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from events
    where work_item_id=${invalid} and type='budget.recovery_required'`);
  expect(reviews.rows[0]!.n).toBe(1);
  for (const [id, state] of [
    [paused, 'paused'],
    [stopped, 'cancelled'],
    [held, 'escalated'],
    [invalid, 'escalated'],
    [question, 'escalated'],
    [missing, 'escalated'],
  ])
    expect((await app.ctx.db.select().from(workItems).where(eq(workItems.id, id!)))[0]?.state).toBe(state);
});

it('retries an unrecorded cycle instead of accepting a report from another cycle', async () => {
  const id = await item('in_progress', 'task.escalated');
  const taskId = await task(id, 'R1', 'escalated', false, null);
  expect(await releaseBudgetEscalations(app.ctx)).toEqual([id]);
  expect((await app.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.state).toBe('ready');
});
