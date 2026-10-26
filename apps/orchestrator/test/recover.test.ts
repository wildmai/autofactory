import { join } from 'node:path';
import { eq, newId, outbox, plans, projects, runs, sql, tasks, workItems } from '@factory/db';
import { seedRoles } from '@factory/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recover } from '../src/app';
import { analystJob } from '../src/jobs/intake';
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

  it('re-sends the clarify run for a needs_info item, which posts questions once even when the run fails', async () => {
    const db = app.ctx.db;
    const projectId = newId();
    await db
      .insert(projects)
      .values({ id: projectId, slug: 'q', name: 'q', config: { project: { slug: 'q', name: 'q' } } });
    const wi = newId();
    await db.insert(workItems).values({
      id: wi,
      projectId,
      provider: 'github',
      externalId: '37',
      externalKey: 'GH #37',
      url: 'u',
      title: 'Featured projects',
      body: 'Add a featured-project section, e.g. fun-bench',
      author: 'a',
      budgetUsd: '15',
      state: 'needs_info',
    });

    await recover(app.ctx);
    const queued = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pgboss.job where name = 'analyst' and data->>'workItemId' = ${wi}`,
    );
    expect(queued.rows[0]!.n).toBe(1);

    // No clone and no harness here, so the run throws: the author still gets the generic question.
    const clarify = async () =>
      (await db.select().from(outbox).where(eq(outbox.projectId, projectId))).map(
        (o) => (o.payload as { op: { body: string } }).op.body,
      );
    await analystJob(app.ctx, { workItemId: wi });
    expect(await clarify()).toEqual([expect.stringContaining('Please describe the expected behavior')]);
    await analystJob(app.ctx, { workItemId: wi });
    expect(await clarify()).toHaveLength(1);
  });

  it('posts nothing when the clarify run is cancelled by a stop, so the next start runs it again', async () => {
    const db = app.ctx.db;
    const projectId = newId();
    await db
      .insert(projects)
      .values({ id: projectId, slug: 'c', name: 'c', config: { project: { slug: 'c', name: 'c' } } });
    const wi = newId();
    await db.insert(workItems).values({
      id: wi,
      projectId,
      provider: 'github',
      externalId: '47',
      externalKey: 'GH #47',
      url: 'u',
      title: 'Friend links',
      body: 'Add a friend-links section',
      author: 'a',
      budgetUsd: '15',
      state: 'needs_info',
    });
    await seedRoles(db, join(import.meta.dirname, '../../../config'));
    const { workspace, harnesses } = app.ctx;
    const runs = { claude_code: harnesses.claude_code.run, codex: harnesses.codex.run };
    const cancelled = async () => ({
      status: 'failed' as const,
      error: 'cancelled',
      exitCode: 143,
      sessionId: null,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, costSource: 'none' },
      transcriptPath: null,
      argv: [],
      output: null,
      validationErrors: [],
    });
    app.ctx.workspace = async () => ({ ensureRepo: async () => {}, repoDir: app.home }) as never;
    harnesses.claude_code.run = cancelled as never;
    harnesses.codex.run = cancelled as never;
    try {
      await analystJob(app.ctx, { workItemId: wi });
    } finally {
      app.ctx.workspace = workspace;
      harnesses.claude_code.run = runs.claude_code;
      harnesses.codex.run = runs.codex;
    }
    expect(await db.select().from(outbox).where(eq(outbox.projectId, projectId))).toEqual([]);
  });
});
