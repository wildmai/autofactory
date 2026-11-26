// ADR 0108: preserve references and spend in observations without returning an execution limit.
import { type Database, newId, plans, projects, runs, tasks, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { costObservationFields, roleSpent, runCostObservation } from '../src/spend';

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
  runCostObservation(database.db, {
    roleId: 'backend',
    roleCapUsd,
    workItemId,
    taskId,
    projectId,
    timeZone: 'UTC',
    dailyUsd,
  });

describe('runCostObservation (0108): preserves references and usage without execution limits', () => {
  it('preserves the role reference independently of project references', async () => {
    const c = await cap(await item(15, 2), 1, 60);
    expect(c).toMatchObject({ roleReferenceUsd: 1, workItemSpentUsd: 2, spentTodayUsd: 2 });
  });

  it('preserves the work item reference without subtracting spend', async () => {
    const c = await cap(await item(15, 13.5), 100, 60);
    expect(c).toMatchObject({ roleReferenceUsd: 100, workItemReferenceUsd: 15 });
  });

  it('keeps daily spend visible even above the reference', async () => {
    await item(50, 58);
    const today = await cap(await item(15, 0), 100, 60);
    expect(today).toMatchObject({ spentTodayUsd: 58, dailyReferenceUsd: 60 });
    await item(50, 5);
    const spent = await cap(await item(15, 0), 100, 60);
    expect(spent).toMatchObject({ spentTodayUsd: 63, dailyReferenceUsd: 60 });
  });

  it('preserves an unspecified role reference', async () => {
    const c = await cap(await item(15, 0), null, 60);
    expect(c).toMatchObject({ roleReferenceUsd: null, workItemReferenceUsd: 15 });
  });

  it('counts only this role on this task without computing remaining allowance', async () => {
    const id = await item(100, 1);
    await taskRun(id, 6);
    await taskRun(id, 4);
    await taskRun(id, 9, 'tester');
    await taskRun(id, 7, 'backend', null);
    const c = await cap(id, 20, null);
    expect(c).toMatchObject({ roleReferenceUsd: 20, roleSpentUsd: 10 });
    expect(await roleSpent(database.db, { roleId: 'backend', workItemId: id, taskId })).toBe(10);
    expect(await roleSpent(database.db, { roleId: 'backend', workItemId: id, taskId: null })).toBe(7);
  });

  it('keeps null references without suppressing their recorded spend', async () => {
    const id = await item(null, 3);
    await taskRun(id, 50);
    const c = await cap(id, null, null);
    expect(c).toMatchObject({
      roleReferenceUsd: null,
      workItemReferenceUsd: null,
      dailyReferenceUsd: null,
    });
  });

  it('logs as snake_case fields', async () => {
    const c = await cap(await item(15, 0), 1, 60);
    expect(costObservationFields(c)).toEqual({
      budget_policy: 'observe_only',
      role_reference_usd: 1,
      role_spent_usd: 0,
      item_reference_usd: 15,
      item_spent_usd: 0,
      daily_reference_usd: 60,
      spent_today_usd: 0,
    });
  });
});
