// Section 15 internal jobs and section 16 notifications: harness health, cleanup, calibration, retro, notify.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  events,
  commands,
  decisions,
  eq,
  judgments,
  newId,
  outbox,
  plans,
  projects,
  roleVersions,
  tasks,
  workItems,
} from '@factory/db';
import { bareRemote } from '@factory/workspace/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configOf } from '../src/context';
import {
  calibration,
  calibrationReport,
  cleanup,
  fillOutcomes,
  harnessHealth,
  harnessStatus,
  isoWeek,
  retro,
  topProbability,
} from '../src/maintenance';
import { notifyJob } from '../src/notify';
import { type TestApp, createTestApp, skeleton } from '../src/testing';

const scratch = mkdtempSync(join(tmpdir(), 'maint-'));
let app: TestApp;
let hook: Server;
let hookUrl: string;
const received: unknown[] = [];

beforeAll(async () => {
  hook = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      received.push(JSON.parse(raw));
      res.writeHead(200).end('ok');
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => hook.once('listening', r));
  hookUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}/hook`;
  app = await createTestApp({
    ...skeleton,
    env: { FACTORY_NOTIFY_WEBHOOK: hookUrl, FACTORY_PUBLIC_URL: 'http://factory.test' },
  });
  await app.start('api');
});
afterAll(async () => {
  await app.stop();
  hook.close();
});

let projectId: string;
beforeEach(async () => {
  const slug = `m${Math.random().toString(36).slice(2, 8)}`;
  projectId = (
    (
      await app.request('POST', '/api/projects', {
        config: {
          project: { slug, name: 'M', timezone: 'UTC' },
          bindings: { github: { owner: 'acme', repo: 'sandbox' }, repo_url: bareRemote() },
          harnesses: { claude_code: { pinned_version: '2.1.326' } },
        },
      })
    ).json as { id: string }
  ).id;
});

const project = async () => (await app.ctx.db.select().from(projects).where(eq(projects.id, projectId)))[0]!;

async function item(state: string, over: Record<string, unknown> = {}) {
  const id = newId();
  await app.ctx.db.insert(workItems).values({
    id,
    projectId,
    provider: 'github',
    externalId: id,
    externalKey: `GH #${Math.floor(Math.random() * 1e6)}`,
    url: 'https://github.test/acme/sandbox/issues/1',
    title: 'Add greet',
    body: 'b',
    author: 'alice',
    state: state as 'done',
    budgetUsd: '15',
    kind: 'feature',
    ...over,
  });
  return id;
}

async function task(workItemId: string, roleId: string, state: string, cycle = 1) {
  const planId = newId();
  await app.ctx.db
    .insert(plans)
    .values({ id: planId, workItemId, version: Math.floor(Math.random() * 1e6), body: {} });
  const id = newId();
  await app.ctx.db.insert(tasks).values({
    id,
    workItemId,
    planId,
    key: `k${Math.floor(Math.random() * 1e4)}`,
    title: 'Implement greet()',
    roleId,
    roleVersion: 1,
    harness: 'claude_code',
    acceptance: [],
    state: state as 'accepted',
    cycle,
  });
  return id;
}

async function judgment(a: {
  checkpoint: string;
  workItemId: string;
  taskId?: string;
  answers: Record<string, unknown>;
}) {
  const id = newId();
  await app.ctx.db.insert(judgments).values({
    id,
    projectId,
    workItemId: a.workItemId,
    taskId: a.taskId ?? null,
    checkpoint: a.checkpoint,
    catalogVersion: 1,
    modelRequested: 'jev-1.13.0',
    stateHash: id,
    request: {},
    answers: a.answers,
    route: 'auto',
    source: 'jev',
    createdAt: new Date(Date.now() - 3_600_000),
  });
  return id;
}

describe('pure helpers', () => {
  it('reports harness status against the pin', () => {
    const config = configOf({
      config: {
        project: { slug: 'x', name: 'X' },
        harnesses: { claude_code: { pinned_version: '2.1.309' } },
      },
    } as never);
    expect(harnessStatus('claude_code', '2.1.309', config).ok).toBe(true);
    expect(harnessStatus('claude_code', '2.1.400', config)).toMatchObject({
      ok: false,
      reason: 'installed 2.1.400, pinned 2.1.309',
    });
    expect(harnessStatus('codex', undefined, config)).toMatchObject({ ok: false, reason: 'not installed' });
    expect(
      harnessStatus('claude_code', '2.1.400', {
        ...config,
        harnesses: { ...config.harnesses, allow_unpinned: true },
      }).ok,
    ).toBe(true);
  });

  it('takes the confidence of noul, choice and score answers', () => {
    expect(topProbability({ a: { noul: 0.2 } })).toBeCloseTo(0.8);
    expect(topProbability({ k: { choice: 'bug', probabilities: { bug: 0.7, feature: 0.3 } } })).toBe(0.7);
    expect(topProbability({ r: { probabilities: [0.1, 0.6, 0.3] } })).toBe(0.6);
  });

  it('labels ISO weeks', () => {
    expect(isoWeek(new Date('2026-10-26T09:00:00Z'))).toBe('2026-W44');
    expect(isoWeek(new Date('2027-01-01T09:00:00Z'))).toBe('2026-W53');
  });
});

describe('harness health', () => {
  it('records a failed check, raises attention and an internal issue, then recovers', async () => {
    const version = vi.spyOn(app.ctx.harnesses.claude_code, 'version').mockResolvedValue('2.1.400');
    try {
      const [claude] = await harnessHealth(app.ctx, await project());
      expect(claude).toMatchObject({ ok: false, version: '2.1.400', pinned: '2.1.326' });
      expect(app.ctx.harnessAvailable('claude_code', configOf(await project()))).toBe(false);
    } finally {
      version.mockRestore();
    }
    const attention = (await app.request('GET', '/api/attention')).json as Array<{
      kind: string;
      projectId: string;
      harness?: string;
    }>;
    expect(attention).toContainEqual(
      expect.objectContaining({ kind: 'harness', projectId, harness: 'claude_code' }),
    );
    const issues = await app.ctx.db.select().from(outbox).where(eq(outbox.projectId, projectId));
    expect(issues.map((o) => (o.payload as { op: { title: string } }).op.title)).toContainEqual(
      expect.stringContaining('Claude Code health check failed'),
    );

    await harnessHealth(app.ctx, await project());
    expect(app.ctx.harnessAvailable('claude_code', configOf(await project()))).toBe(true);
    const after = (await app.request('GET', '/api/attention')).json as Array<{
      kind: string;
      projectId: string;
    }>;
    expect(after.some((a) => a.kind === 'harness' && a.projectId === projectId)).toBe(false);
    // Unchanged state writes no new event.
    const before = (await app.ctx.db.select().from(events).where(eq(events.type, 'harness.health'))).length;
    await harnessHealth(app.ctx, await project());
    expect((await app.ctx.db.select().from(events).where(eq(events.type, 'harness.health'))).length).toBe(
      before,
    );
  });
});

describe('cleanup', () => {
  it('tidies done items at once, and other settled items after 7 days (0069)', async () => {
    const old = await item('rejected', { updatedAt: new Date(Date.now() - 8 * 86_400_000) });
    const recent = await item('cancelled');
    const done = await item('done');
    const keys = new Map<string, string>();
    for (const id of [old, recent, done]) {
      const [w] = await app.ctx.db.select().from(workItems).where(eq(workItems.id, id));
      keys.set(id, w!.externalKey);
    }
    const ws = await app.ctx.workspace(await project());
    await ws.ensureRepo();
    const slug = (k: string) =>
      k
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
    const dir = (id: string) => join(ws.root, 'worktrees', slug(keys.get(id)!));
    for (const id of [old, recent, done]) {
      mkdirSync(join(dir(id), 'be'), { recursive: true });
      writeFileSync(join(dir(id), 'be', 'f.txt'), 'x');
    }
    expect(await cleanup(app.ctx, await project())).toBe(2);
    expect(existsSync(dir(old))).toBe(false);
    expect(existsSync(dir(done))).toBe(false);
    // A cancelled item may be reopened within the week.
    expect(existsSync(dir(recent))).toBe(true);
  });
});

describe('calibration', () => {
  it('fills outcomes from overrides, human decisions and how tasks ended, then reports', async () => {
    const done = await item('done');
    const t = await task(done, 'backend', 'accepted');
    const triage = await judgment({
      checkpoint: 'intake.triage',
      workItemId: done,
      answers: { kind: { choice: 'bug', probabilities: { bug: 0.9, feature: 0.1 } } },
    });
    await app.ctx.db.insert(commands).values({
      id: newId(),
      workItemId: done,
      sourceCommentId: newId(),
      actor: 'alice',
      command: 'type',
      args: ['feature'],
      accepted: true,
    });
    const acc = await judgment({
      checkpoint: 'check.acceptance',
      workItemId: done,
      taskId: t,
      answers: { AC1: { noul: 0.92 } },
    });
    const t2 = await task(done, 'backend', 'accepted', 2);
    const cls = await judgment({
      checkpoint: 'act.failure_class',
      workItemId: done,
      taskId: t2,
      answers: { class: { choice: 'implementation_bug', probabilities: { implementation_bug: 0.6 } } },
    });
    await app.ctx.db.insert(decisions).values({
      id: newId(),
      workItemId: done,
      taskId: t2,
      cycle: 1,
      action: 'replan',
      reason: 'person replanned',
      decidedBy: 'human',
    });
    const running = await item('in_progress');
    const open = await judgment({
      checkpoint: 'intake.triage',
      workItemId: running,
      answers: { kind: { choice: 'feature', probabilities: { feature: 0.95 } } },
    });

    expect(await fillOutcomes(app.ctx, projectId)).toBe(3);
    const outcome = async (id: string) =>
      (await app.ctx.db.select().from(judgments).where(eq(judgments.id, id)))[0]!.outcome;
    expect(await outcome(triage)).toMatchObject({
      overridden: true,
      correct: false,
      reason: 'typed feature',
    });
    expect(await outcome(acc)).toMatchObject({ overridden: false, correct: true });
    expect(await outcome(cls)).toMatchObject({ overridden: true, correct: false });
    expect(await outcome(open)).toBeNull();

    const report = await calibrationReport(app.ctx, projectId, configOf(await project()));
    expect(report.body).toContain('### intake.triage');
    expect(report.body).toContain('1 judgments settled, 1 overridden (100%)');
    expect(report.body).toContain('| 0.9–1.0 | 1 | 0% |');
  });

  it('files the weekly report as an internal issue on Mondays only, when judgments settled', async () => {
    const titles = async () =>
      (await app.ctx.db.select().from(outbox).where(eq(outbox.projectId, projectId))).map(
        (o) => (o.payload as { op: { title: string } }).op.title,
      );
    await calibration(app.ctx, await project(), new Date('2026-10-26T04:00:00Z'));
    expect(await titles()).toEqual([]);
    await judgment({
      checkpoint: 'intake.triage',
      workItemId: await item('done'),
      answers: { kind: { choice: 'feature', probabilities: { feature: 0.9 } } },
    });
    await calibration(app.ctx, await project(), new Date('2026-10-27T04:00:00Z'));
    expect(await titles()).toEqual([]);
    await calibration(app.ctx, await project(), new Date('2026-10-26T04:00:00Z'));
    expect(await titles()).toEqual(['Jev calibration report 2026-W44']);
  });
});

describe('role retro', () => {
  it('proposes a draft version and an internal issue for a role with failures, once', async () => {
    const scenario = join(scratch, 'retro.json');
    writeFileSync(
      scenario,
      JSON.stringify({
        turns: [
          {
            when: { prompt_includes: 'Mode: retro' },
            cost_usd: 0.12,
            report: {
              summary: 'Two tasks missed edge cases.',
              changes: ['Ask for an empty-input test before finishing'],
              prompt: 'You are the backend engineer. Always test empty input.',
              note: 'test empty input',
            },
          },
        ],
      }),
    );
    process.env.FAKE_SCENARIO = scenario;
    const w = await item('done');
    for (let i = 0; i < 4; i++) await task(w, 'backend', 'accepted');
    await task(w, 'backend', 'accepted', 2);
    await task(w, 'tester', 'accepted');

    const before = (await app.ctx.db.select().from(roleVersions).where(eq(roleVersions.roleId, 'backend')))
      .length;
    expect(await retro(app.ctx, await project())).toEqual(['backend']);
    const versions = await app.ctx.db.select().from(roleVersions).where(eq(roleVersions.roleId, 'backend'));
    expect(versions.length).toBe(before + 1);
    const draft = versions.find((v) => !v.published)!;
    expect(draft).toMatchObject({
      createdBy: 'retro',
      prompt: 'You are the backend engineer. Always test empty input.',
    });
    const issues = await app.ctx.db.select().from(outbox).where(eq(outbox.projectId, projectId));
    expect((issues[0]!.payload as { op: { title: string; body: string } }).op).toMatchObject({
      title: `Role retro: proposed backend v${draft.version}`,
      body: expect.stringContaining('Ask for an empty-input test'),
    });
    const [e] = await app.ctx.db.select().from(events).where(eq(events.type, 'role.retro'));
    expect(e!.data).toMatchObject({ role: 'backend', status: 'succeeded', cost_usd: 0.12 });

    // The open draft blocks another proposal until someone publishes or discards it.
    expect(await retro(app.ctx, await project())).toEqual([]);
    await app.request('DELETE', `/api/roles/backend/versions/${draft.version}`);
  });

  it('counts a task escalated and then retried to acceptance, and one replanned after a failure', async () => {
    const before = (await app.ctx.db.select().from(roleVersions).where(eq(roleVersions.roleId, 'frontend')))
      .length;
    const w = await item('done');
    for (let i = 0; i < 3; i++) await task(w, 'frontend', 'accepted');
    // A replan alone (a carried-over task) is not settled work for the retro.
    await task(w, 'frontend', 'superseded');
    expect(await retro(app.ctx, await project())).toEqual([]);

    const retried = await task(w, 'frontend', 'accepted');
    const replanned = await task(w, 'frontend', 'superseded');
    for (const [taskId, action, reason] of [
      [retried, 'escalate', 'Failure class is unclear (top missing_info at 0.38).'],
      [replanned, 'replan', 'The plan is wrong (p=0.80).'],
    ] as const)
      await app.ctx.db
        .insert(decisions)
        .values({ id: newId(), workItemId: w, taskId, cycle: 1, action, reason, decidedBy: 'rule' });
    const scenario = join(scratch, 'retro-frontend.json');
    writeFileSync(
      scenario,
      JSON.stringify({
        turns: [
          {
            when: { prompt_includes: 'Failure class is unclear' },
            report: {
              summary: 's',
              changes: ['c'],
              prompt: 'You are the frontend developer. Run the checks.',
              note: 'n',
            },
          },
        ],
      }),
    );
    process.env.FAKE_SCENARIO = scenario;
    expect(await retro(app.ctx, await project())).toEqual(['frontend']);
    const versions = await app.ctx.db.select().from(roleVersions).where(eq(roleVersions.roleId, 'frontend'));
    expect(versions.length).toBe(before + 1);
    await app.request(
      'DELETE',
      `/api/roles/frontend/versions/${versions.find((v) => !v.published)!.version}`,
    );
  });
});

describe('notifications', () => {
  it('posts to the webhook for escalations and approvals the project asked for', async () => {
    received.length = 0;
    const w = await item('escalated');
    expect(
      await notifyJob(app.ctx, { workItemId: w, state: 'escalated', reason: 'Same failure twice' }),
    ).toEqual(['webhook']);
    expect(received[0]).toMatchObject({
      text: expect.stringContaining('Escalated: GH #'),
      work_item: { id: w, state: 'escalated', run_url: `http://factory.test/runs/${w}` },
    });

    const p = await project();
    await app.request('PUT', `/api/projects/${projectId}/settings`, {
      ...(p.config as object),
      notifications: { email_on_escalation: true, notify_on_approval_waiting: false },
    });
    expect(await notifyJob(app.ctx, { workItemId: w, state: 'awaiting_approval', reason: null })).toEqual([]);
    expect(received.length).toBe(1);
  });
});
