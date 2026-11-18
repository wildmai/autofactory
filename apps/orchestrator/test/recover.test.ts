import { join } from 'node:path';
import { eq, newId, outbox, plans, projects, runs, sql, tasks, workItems } from '@factory/db';
import { seedRoles } from '@factory/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recover } from '../src/app';
import { analystJob } from '../src/jobs/intake';
import { reapDeadRuns } from '../src/resume';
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

  // Docs/decisions/0085: another process's live work is left alone; only lapsed leases and dead jobs are recovered.
  it('leaves a run with a live lease and a job with a fresh heartbeat to the process that holds them', async () => {
    const db = app.ctx.db;
    const projectId = newId();
    await db
      .insert(projects)
      .values({ id: projectId, slug: 'l', name: 'l', config: { project: { slug: 'l', name: 'l' } } });
    const wi = newId();
    await db.insert(workItems).values({
      id: wi,
      projectId,
      provider: 'github',
      externalId: '2',
      externalKey: 'GH #2',
      url: 'u',
      title: 't',
      body: 'b',
      author: 'a',
      budgetUsd: '15',
      state: 'in_progress',
    });
    const planId = newId();
    await db.insert(plans).values({ id: planId, workItemId: wi, version: 1, body: { tasks: [] } });
    const task = async (key: string, state: 'running' | 'checking') => {
      const id = newId();
      await db.insert(tasks).values({
        id,
        workItemId: wi,
        planId,
        key,
        title: key,
        roleId: 'backend',
        roleVersion: 1,
        harness: 'claude_code',
        acceptance: [],
        state,
      });
      return id;
    };
    const run = async (taskId: string, leaseUntil: Date) => {
      const id = newId();
      await db.insert(runs).values({
        id,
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
        startedAt: new Date(Date.now() - 10 * 60_000),
        leaseOwner: 'other-process',
        leaseUntil,
      });
      return id;
    };
    const held = await task('held', 'running');
    const heldRun = await run(held, new Date(Date.now() + 30_000));
    const dead = await task('dead', 'running');
    const deadRun = await run(dead, new Date(Date.now() - 30_000));
    // A checking task whose checks job another process runs (fresh heartbeat), and one whose job died.
    const checking = await task('checking', 'checking');
    const orphan = await task('orphan', 'checking');
    const failed: string[] = [];
    const queue = Object.create(app.ctx.queue) as typeof app.ctx.queue;
    queue.queued = async () => [
      {
        id: 'j1',
        queue: 'checks',
        data: { taskId: checking },
        state: 'active',
        startedOn: new Date(),
        alive: true,
      },
      {
        id: 'j2',
        queue: 'checks',
        data: { taskId: orphan },
        state: 'active',
        startedOn: new Date(),
        alive: false,
      },
    ];
    queue.failAbandoned = async (jobs) => {
      failed.push(...jobs.map((j) => j.id));
    };

    await recover({ ...app.ctx, queue });

    expect(failed).toEqual(['j2']);
    const status = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!.status;
    expect(await status(heldRun)).toBe('running');
    expect(await status(deadRun)).toBe('failed');
    const state = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.state;
    expect(await state(held)).toBe('running');
    expect(await state(dead)).toBe('deciding');
    expect(await state(checking)).toBe('checking');
    const sent = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pgboss.job where name = 'checks' and data->>'taskId' = ${orphan}`,
    );
    expect(sent.rows[0]!.n).toBe(1);
  });

  // Docs/decisions/0086: between polls, the lease loop's sweep fails a dead process's runs and resumes their items.
  it('sweeps the runs of a process that died, without waiting for a poll, and leaves live ones alone', async () => {
    const db = app.ctx.db;
    const projectId = newId();
    await db
      .insert(projects)
      .values({ id: projectId, slug: 'sw', name: 'sw', config: { project: { slug: 'sw', name: 'sw' } } });
    const setup = async (n: number, leaseUntil: Date) => {
      const wi = newId();
      await db.insert(workItems).values({
        id: wi,
        projectId,
        provider: 'github',
        externalId: String(100 + n),
        externalKey: `GH #${100 + n}`,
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
        key: 't',
        title: 't',
        roleId: 'backend',
        roleVersion: 1,
        harness: 'claude_code',
        acceptance: [],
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
        startedAt: new Date(Date.now() - 10 * 60_000),
        leaseOwner: 'other-process',
        leaseUntil,
      });
      return { taskId, runId };
    };
    const dead = await setup(1, new Date(Date.now() - 5_000));
    const live = await setup(2, new Date(Date.now() + 30_000));
    const queue = Object.create(app.ctx.queue) as typeof app.ctx.queue;
    queue.queued = async () => [];

    expect(await reapDeadRuns({ ...app.ctx, queue })).toBe(1);

    const run = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
    expect(await run(dead.runId)).toMatchObject({ status: 'failed', error: 'run_lost' });
    expect((await run(live.runId)).status).toBe('running');
    const state = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.state;
    expect(await state(dead.taskId)).toBe('deciding');
    expect(await state(live.taskId)).toBe('running');
    // Nothing more is dead: the next sweep does nothing.
    expect(await reapDeadRuns({ ...app.ctx, queue })).toBe(0);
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
