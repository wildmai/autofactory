import { eq, newId, plans, projects, runs, tasks, workItems } from '@factory/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recover } from '../src/app';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

let app: TestApp;
beforeAll(async () => {
  app = await createTestApp(skeleton);
  await app.ctx.queue.start(); // queue only: no workers, so nothing moves the task past `deciding`
});
afterAll(async () => {
  await app.ctx.queue.stop();
  await app.ctx.database.close();
});

describe('recover (section 6.4)', () => {
  it('fails runs left running by a crash and sends their tasks to Act', async () => {
    const db = app.ctx.db;
    const projectId = newId();
    await db
      .insert(projects)
      .values({ id: projectId, slug: 'r', name: 'r', config: { project: { slug: 'r', name: 'r' } } });
    const wi = newId();
    await db.insert(workItems).values({
      id: wi,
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
    });
    const planId = newId();
    await db.insert(plans).values({ id: planId, workItemId: wi, version: 1, body: { tasks: [] } });
    const taskId = newId();
    await db.insert(tasks).values({
      id: taskId,
      workItemId: wi,
      planId,
      key: 'be',
      title: 'be',
      roleId: 'backend',
      roleVersion: 1,
      harness: 'claude_code',
      acceptance: [],
      maxCycles: 3,
      state: 'running',
    });
    const runId = newId();
    await db.insert(runs).values({
      id: runId,
      workItemId: wi,
      taskId,
      kind: 'worker',
      roleId: 'backend',
      roleVersion: 1,
      harness: 'claude_code',
      harnessVersion: 'x',
      argv: [],
      status: 'running',
      cycle: 1,
    });

    await recover(app.ctx);

    expect((await db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({
      status: 'failed',
      error: 'orchestrator_restart',
    });
    expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!.state).toBe('deciding');
  });
});
