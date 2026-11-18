// Docs/decisions/0086: a timer follows the task's state. A run that asks to wait after its task was stopped records no
// timer, and a timer whose task no longer waits is cancelled when due, so no later run is told a wait is over.
import { events, timers, eq, newId, plans, projects, tasks, workItems } from '@factory/db';
import type { TaskRow, WorkItemRow } from '@factory/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestApp, createTestApp, skeleton } from '../src/testing';
import { fireDueTimers, waitOnTimer } from '../src/timers';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp(skeleton);
});
afterAll(async () => {
  await app.ctx.database.close();
});

async function readyTask(): Promise<{ task: TaskRow; item: WorkItemRow }> {
  const db = app.ctx.db;
  const projectId = newId();
  await db.insert(projects).values({
    id: projectId,
    slug: `t-${projectId.slice(-12)}`,
    name: 't',
    config: { project: { slug: 't', name: 't' } },
  });
  const [item] = (await db
    .insert(workItems)
    .values({
      id: newId(),
      projectId,
      provider: 'github',
      externalId: '1',
      externalKey: 'GH #1',
      url: 'u',
      title: 't',
      body: 'b',
      author: 'a',
      budgetUsd: '15',
      state: 'in_progress',
    })
    .returning()) as [WorkItemRow];
  const planId = newId();
  await db.insert(plans).values({ id: planId, workItemId: item.id, version: 1, body: { tasks: [] } });
  const [task] = (await db
    .insert(tasks)
    .values({
      id: newId(),
      workItemId: item.id,
      planId,
      key: 'be',
      title: 'be',
      roleId: 'backend',
      roleVersion: 1,
      harness: 'claude_code',
      acceptance: [],
      // Stopped and made ready again as the run ended: it is not running.
      state: 'ready',
    })
    .returning()) as [TaskRow];
  return { task, item };
}

describe('timers follow the task (0086)', () => {
  it('records no wait for a task that is no longer running', async () => {
    const { task, item } = await readyTask();
    const waits = await waitOnTimer(app.ctx, {
      task,
      item,
      runId: newId(),
      sessionId: null,
      wait: { minutes: 30, reason: 'CI is running' },
    });
    expect(waits).toBe(false);
    expect(await app.ctx.db.select().from(timers).where(eq(timers.taskId, task.id))).toEqual([]);
    const set = await app.ctx.db.select().from(events).where(eq(events.taskId, task.id));
    expect(set.map((e) => e.type)).not.toContain('timer.set');
  });

  it('cancels a due timer whose task no longer waits, and records no firing', async () => {
    const { task, item } = await readyTask();
    const id = newId();
    await app.ctx.db.insert(timers).values({
      id,
      projectId: item.projectId,
      workItemId: item.id,
      taskId: task.id,
      fireAt: new Date(Date.now() - 1000),
      minutes: 5,
      reason: 'r',
    });
    expect(await fireDueTimers(app.ctx)).toBe(0);
    const [row] = await app.ctx.db.select().from(timers).where(eq(timers.id, id));
    expect(row!.status).toBe('cancelled');
    const fired = await app.ctx.db.select().from(events).where(eq(events.taskId, task.id));
    expect(fired.map((e) => e.type)).not.toContain('timer.fired');
  });
});
