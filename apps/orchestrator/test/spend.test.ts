// Docs/decisions/0030: a run's --max-budget-usd is the least of the role's cap, the work item's budget left and the
// day's; the log line says which one set it, so an operator can see why a run stopped on error_max_budget_usd.
// Docs/decisions/0064: the role's cap is its quota per task, less what it already spent there; any limit may be
// unlimited (null).
import { type Database, newId, plans, projects, runs, tasks, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { costCapFields, quotaUsedUp, roleSpent, runCostCap } from '../src/spend';

let database: Database;
let projectId: string;

beforeAll(async () => {
  database = await resetTestDb();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await truncateAll(database);
  projectId = newId();
  const config = parseFactoryConfig({
    project: { slug: 'p', name: 'P', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'site' } },
  });
  await database.db.insert(projects).values({ id: projectId, slug: 'p', name: 'P', config });
});

/** A work item with `budget` (null: unlimited), and one supervisor run today that cost `spent`. */
async function item(budget: number | null, spent: number): Promise<string> {
  const id = newId();
  await database.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: id.slice(-6),
    externalKey: `GH #${id.slice(-6)}`,
    url: 'https://github.test/acme/site/issues/1',
    title: 't',
    body: 'b',
    author: 'alice',
    state: 'triaging',
    budgetUsd: budget === null ? null : String(budget),
  });
  if (spent > 0)
    await database.db.insert(runs).values({
      id: newId(),
      workItemId: id,
      kind: 'supervisor',
      roleId: 'supervisor',
      roleVersion: 1,
      harness: 'claude_code',
      harnessVersion: 'x',
      argv: [],
      status: 'succeeded',
      usage: { cost_usd: spent },
    });
  return id;
}

/** A backend task's run on `workItemId`: the backend quota counts only these. */
const taskId = newId();
async function taskRun(workItemId: string, cost: number, roleId = 'backend', task: string | null = taskId) {
  if (task) {
    const planId = newId();
    await database.db
      .insert(plans)
      .values({ id: planId, workItemId, version: 1, body: {} })
      .onConflictDoNothing();
    await database.db
      .insert(tasks)
      .values({
        id: task,
        workItemId,
        planId,
        key: 'be',
        title: 'be',
        roleId: 'backend',
        roleVersion: 1,
        harness: 'claude_code',
        acceptance: [],
      })
      .onConflictDoNothing();
  }
  await database.db.insert(runs).values({
    id: newId(),
    workItemId,
    taskId: task,
    kind: 'worker',
    roleId,
    roleVersion: 1,
    harness: 'claude_code',
    harnessVersion: 'x',
    argv: [],
    status: 'succeeded',
    usage: { cost_usd: cost },
  });
}

const cap = (workItemId: string, roleCapUsd: number | null, dailyUsd: number | null) =>
  runCostCap(database.db, {
    roleId: 'backend',
    roleCapUsd,
    workItemId,
    taskId,
    projectId,
    timeZone: 'UTC',
    dailyUsd,
  });

describe('runCostCap', () => {
  it('is the role cap when the item and the day have more left', async () => {
    const c = await cap(await item(15, 2), 1, 60);
    expect(c).toMatchObject({ capUsd: 1, limitedBy: 'role', workItemSpentUsd: 2, spentTodayUsd: 2 });
  });

  it('is what the work item has left under a larger role cap', async () => {
    const c = await cap(await item(15, 13.5), 100, 60);
    expect(c).toMatchObject({ capUsd: 1.5, limitedBy: 'work_item', roleCapUsd: 100, workItemBudgetUsd: 15 });
  });

  it('is what the day has left, and $0.01 once the day is spent', async () => {
    await item(50, 58);
    const today = await cap(await item(15, 0), 100, 60);
    expect(today).toMatchObject({ capUsd: 2, limitedBy: 'daily', spentTodayUsd: 58, dailyCapUsd: 60 });
    await item(50, 5);
    const spent = await cap(await item(15, 0), 100, 60);
    expect(spent).toMatchObject({ capUsd: 0.01, limitedBy: 'daily', spentTodayUsd: 63 });
  });

  it('has no role limit when the role quota is unlimited', async () => {
    const c = await cap(await item(15, 0), null, 60);
    expect(c).toMatchObject({ capUsd: 15, limitedBy: 'work_item', roleCapUsd: null });
  });

  it('is what is left of the quota on this task, counting only this role on this task (0064)', async () => {
    const id = await item(100, 1);
    await taskRun(id, 6);
    await taskRun(id, 4);
    await taskRun(id, 9, 'tester');
    await taskRun(id, 7, 'backend', null);
    const c = await cap(id, 20, null);
    expect(c).toMatchObject({ capUsd: 10, limitedBy: 'role', roleSpentUsd: 10 });
    expect(await roleSpent(database.db, { roleId: 'backend', workItemId: id, taskId })).toBe(10);
    expect(await roleSpent(database.db, { roleId: 'backend', workItemId: id, taskId: null })).toBe(7);
  });

  it('has no cap when every limit is unlimited (0064)', async () => {
    const id = await item(null, 3);
    await taskRun(id, 50);
    const c = await cap(id, null, null);
    expect(c).toMatchObject({
      capUsd: null,
      limitedBy: 'none',
      roleCapUsd: null,
      workItemBudgetUsd: null,
      dailyCapUsd: null,
    });
  });

  it('says when the quota is used up, and never for an unlimited one (0064)', async () => {
    const id = await item(100, 0);
    await taskRun(id, 20);
    const used = (capUsd: number | null) =>
      quotaUsedUp(database.db, { roleId: 'backend', capUsd, workItemId: id, taskId });
    expect(await used(20)).toEqual({ used: true, spent: 20 });
    expect(await used(25)).toEqual({ used: false, spent: 20 });
    expect((await used(null)).used).toBe(false);
  });

  it('logs as snake_case fields', async () => {
    const c = await cap(await item(15, 0), 1, 60);
    expect(costCapFields(c)).toEqual({
      max_budget_usd: 1,
      limited_by: 'role',
      role_cap_usd: 1,
      role_spent_usd: 0,
      item_budget_usd: 15,
      item_spent_usd: 0,
      daily_cap_usd: 60,
      spent_today_usd: 0,
    });
  });
});
