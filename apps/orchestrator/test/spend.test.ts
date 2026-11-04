// Docs/decisions/0030: a run's --max-budget-usd is the least of the role's cap, the work item's budget left and the
// day's; the log line says which one set it, so an operator can see why a run stopped on error_max_budget_usd.
import { type Database, newId, projects, runs, workItems } from '@factory/db';
import { resetTestDb, truncateAll } from '@factory/db/testing';
import { parseFactoryConfig } from '@factory/registry';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { costCapFields, runCostCap } from '../src/spend';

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

/** A work item with `budget`, and one run today that cost `spent`. */
async function item(budget: number, spent: number): Promise<string> {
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
    budgetUsd: String(budget),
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

const cap = (workItemId: string, roleCapUsd: number, dailyUsd: number) =>
  runCostCap(database.db, { roleCapUsd, workItemId, projectId, timeZone: 'UTC', dailyUsd });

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

  it('has no role limit when the role cap is 0', async () => {
    const c = await cap(await item(15, 0), 0, 60);
    expect(c).toMatchObject({ capUsd: 15, limitedBy: 'work_item' });
  });

  it('logs as snake_case fields', async () => {
    const c = await cap(await item(15, 0), 1, 60);
    expect(costCapFields(c)).toEqual({
      max_budget_usd: 1,
      limited_by: 'role',
      role_cap_usd: 1,
      item_budget_usd: 15,
      item_spent_usd: 0,
      daily_cap_usd: 60,
      spent_today_usd: 0,
    });
  });
});
