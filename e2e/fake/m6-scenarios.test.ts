// M6 acceptance (section 17), fake mode: the ten scenarios of section 2, one test each.
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { schedules, sql } from '@factory/db';
import { maintenanceJob } from '@factory/orchestrator/maintenance';
import { type TestApp, waitFor } from '@factory/orchestrator/testing';
import { FakeTracker, parseMarker } from '@factory/trackers';
import { afterEach, describe, expect, it } from 'vitest';
import { greetFiles, workItemState } from './helpers';
import { type Stack, brokenGreet, edgeTest, featurePlan, plan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-m6-'));
const ROOT = join(import.meta.dirname, '../..');
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const fullRun = (times = 1) => ({
  turns: [
    turns.plan(featurePlan(), times),
    turns.task('be', greetFiles),
    turns.task('qa', edgeTest),
    turns.review('rv'),
  ],
});

type Binding = {
  id: string;
  status: string;
  verification: Array<{ check: string; ok: boolean; warning?: boolean; fix: string | null }> | null;
};
const bindingOf = async (app: TestApp) =>
  ((await app.request('GET', '/api/projects')).json as Array<{ bindings: Binding[] }>)[0]!.bindings[0]!;
const drained = (s: Stack) =>
  waitFor(
    async () => {
      const r = await s.app.ctx.db.execute<{ n: number }>(
        sql`select count(*)::int as n from outbox where status in ('pending', 'failed')`,
      );
      return r.rows[0]!.n === 0;
    },
    { what: 'outbox drained' },
  );
type Run = {
  id: string;
  taskId: string | null;
  roleId: string;
  kind: string;
  startedAt: string;
  endedAt: string;
  argv: string[];
  output: unknown;
  cycle: number | null;
};
type Full = {
  item: { id: string };
  tasks: Array<{
    id: string;
    key: string;
    state: string;
    cycle: number;
    roleId: string;
    roleVersion: number;
    harness: string;
    dependsOn: string[];
  }>;
  runs: Run[];
  checks: Array<{ taskId: string; cycle: number; name: string; ok: boolean }>;
  decisions: Array<{
    taskId: string | null;
    cycle: number | null;
    action: string;
    ruleId: string | null;
    decidedBy: string;
  }>;
  judgments: Array<{ checkpoint: string; source: string; route: string }>;
  plan: { version: number } | null;
};
const full = async (s: Stack, key: string): Promise<Full> => {
  const id = (await s.detail(key)).item.id;
  return (await s.app.request('GET', `/api/work-items/${id}`)).json as Full;
};
const settings = async (s: Stack) =>
  (await s.app.request('GET', `/api/projects/${s.projectId}/settings`)).json as Record<string, unknown>;

describe('Section 2 scenarios (fake)', () => {
  it('1: binds a project; a failing check names its fix; fixing it verifies the binding', async () => {
    stack = await startStack(scratch, [], { turns: [] });
    const s = stack;
    let b = await bindingOf(s.app);
    expect(b.status).toBe('verified');
    expect(b.verification!.map((c) => c.check)).toEqual(
      expect.arrayContaining(['Token valid', 'Push access', 'Labels', 'Webhook', 'Harness claude_code']),
    );
    expect(b.verification!.every((c) => c.ok || c.warning)).toBe(true);

    const config = await settings(s);
    const pin = (v: string) => ({
      ...config,
      harnesses: {
        ...(config.harnesses as object),
        claude_code: { pinned_version: v, slots: 4, model: null },
      },
    });
    await s.app.request('PUT', `/api/projects/${s.projectId}/settings`, pin('9.9.9'));
    await s.app.request('POST', `/api/bindings/${b.id}/verify`);
    b = await waitFor(async () => ((x) => (x.status === 'failed' ? x : null))(await bindingOf(s.app)), {
      what: 'failed verification',
    });
    const failed = b.verification!.find((c) => !c.ok && !c.warning)!;
    expect(failed.check).toBe('Harness claude_code');
    expect(failed.fix).toMatch(/Install the pinned version/);

    await s.app.request('PUT', `/api/projects/${s.projectId}/settings`, pin('2.1.326'));
    await s.app.request('POST', `/api/bindings/${b.id}/verify`);
    await waitFor(async () => (await bindingOf(s.app)).status === 'verified', { what: 'verified again' });
  });

  it('2: an issue becomes a work item within 10 s of a signed webhook, and from the reconcile poll', async () => {
    const secret = 'whsec-test';
    const tracker = new FakeTracker('github', 'factory-bot', secret);
    stack = await startStack(scratch, [], fullRun(2), {}, { tracker });
    const s = stack;
    const issue = tracker.openIssue({
      title: 'Add a greet function',
      body: 'greet(name)',
      labels: ['factory'],
      author: 'alice',
    });
    const body = JSON.stringify({
      action: 'labeled',
      issue: {
        number: Number(issue.externalId),
        title: issue.title,
        body: issue.body,
        state: 'open',
        labels: [{ name: 'factory' }],
        user: { login: 'alice', type: 'User' },
        html_url: issue.url,
        updated_at: issue.updatedAt,
      },
      repository: { full_name: 'acme/sandbox' },
    });
    const started = Date.now();
    const res = await s.app.server!.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'd-1',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    await waitFor(async () => (await workItemState(s.app, s.projectId, issue.externalKey)) !== null, {
      what: 'work item from webhook',
      timeoutMs: 10_000,
    });
    expect(Date.now() - started).toBeLessThan(10_000);

    // A forged delivery is refused; the poll (reconcile) picks up an issue no webhook announced.
    const forged = await s.app.server!.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-hub-signature-256': 'sha256=00',
      },
      payload: body,
    });
    expect(forged.statusCode).toBe(401);
    const polled = tracker.openIssue({ title: 'Second', body: 'x', labels: ['factory'], author: 'alice' });
    await s.reconcile();
    await waitFor(async () => (await workItemState(s.app, s.projectId, polled.externalKey)) !== null, {
      what: 'work item from poll',
    });
  });

  it('3: triage is stored as a judgment, routed by threshold and posted as a comment', async () => {
    stack = await startStack(scratch, [], fullRun());
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    const triage = d.judgments.find((j) => j.checkpoint === 'intake.triage')!;
    expect(triage).toMatchObject({ source: 'jev', route: 'auto' });
    await drained(s);
    const picked = s.app.tracker
      .commentsOn(issue.externalId)
      .find((c) => parseMarker(c.body)?.attrs.step === 'picked_up')!;
    expect(picked.body).toContain('**Triage:** feature · readiness');
    expect(picked.body).toContain('(routed automatically)');
  });

  it('4: a supervisor plan with roles and dependencies runs independent tasks in parallel', async () => {
    const parallel = plan([
      {
        key: 'ar',
        role: 'architect',
        title: 'Write the greet contract',
        depends_on: [],
        allowed_paths: ['docs/contracts/**'],
      },
      { key: 'fe', role: 'frontend', title: 'Greeting page', depends_on: ['ar'], allowed_paths: ['web/**'] },
      {
        key: 'be',
        role: 'backend',
        title: 'Implement greet()',
        depends_on: ['ar'],
        allowed_paths: ['src/**', 'tests/greet.test.js'],
      },
      {
        key: 'qa',
        role: 'tester',
        title: 'Edge cases',
        depends_on: ['fe', 'be'],
        allowed_paths: ['tests/greet-edge.test.js'],
      },
      {
        key: 'rv',
        role: 'reviewer',
        title: 'Review',
        depends_on: ['ar', 'fe', 'be', 'qa'],
        allowed_paths: [],
      },
    ]);
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(parallel),
        turns.task('ar', { 'docs/contracts/greet.md': '# greet\n\nReturns `Hello, <name>!`.\n' }),
        {
          when: { prompt_includes: 'Mode: contract alignment' },
          report: { verdict: 'approve', summary: 'The greeting matches the issue.', findings: [] },
        },
        turns.task('fe', { 'web/greet.html': '<p id="greeting"></p>\n' }, {}, { sleep_ms: 2500 }),
        turns.task('be', greetFiles, {}, { sleep_ms: 2500 }),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.roleId, t.dependsOn])).toEqual([
      ['ar', 'architect', []],
      ['fe', 'frontend', ['ar']],
      ['be', 'backend', ['ar']],
      ['qa', 'tester', ['fe', 'be']],
      ['rv', 'reviewer', ['ar', 'fe', 'be', 'qa']],
    ]);
    expect(d.tasks.every((t) => t.state === 'accepted')).toBe(true);
    const run = (role: string) => d.runs.find((r) => r.roleId === role && r.kind === 'worker')!;
    const [fe, be] = [run('frontend'), run('backend')];
    expect(Date.parse(fe.startedAt)).toBeLessThan(Date.parse(be.endedAt));
    expect(Date.parse(be.startedAt)).toBeLessThan(Date.parse(fe.endedAt));
  });

  it('5: role prompt, skills, tools, MCP servers, harness and budget are edited, versioned and used', async () => {
    stack = await startStack(scratch, [], fullRun());
    const s = stack;
    type Role = {
      id: string;
      currentVersion: number;
      current: { spec: Record<string, unknown>; prompt: string };
    };
    const backend = ((await s.app.request('GET', '/api/roles')).json as Role[]).find(
      (r) => r.id === 'backend',
    )!;
    const spec = backend.current.spec as {
      skills: string[];
      tools: { allow: string[]; deny: string[] };
      mcp_servers: string[];
      budget: Record<string, number>;
    };
    const draft = await s.app.request('POST', '/api/roles/backend/versions', {
      spec: {
        ...spec,
        harness: 'codex',
        skills: [...new Set([...spec.skills, 'error-handling'])],
        tools: { ...spec.tools, allow: [...spec.tools.allow, 'Bash(npm run lint:*)'] },
        mcp_servers: [...new Set([...spec.mcp_servers, 'docs-search'])],
        budget: { ...spec.budget, max_minutes: 25 },
      },
      prompt: `${backend.current.prompt}\nPrefer small functions.`,
      note: 'Codex, lint, docs search',
    });
    expect(draft.status).toBe(201);
    const v = (draft.json as { version: number }).version;
    expect((await s.app.request('POST', `/api/roles/backend/versions/${v}/publish`)).status).toBe(200);
    const versions = (await s.app.request('GET', '/api/roles/backend/versions')).json as Array<{
      version: number;
      published: boolean;
    }>;
    expect(versions.map((x) => x.version)).toContain(backend.currentVersion);

    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    const be = d.tasks.find((t) => t.key === 'be')!;
    expect(be).toMatchObject({ roleVersion: v, harness: 'codex' });
    const beRun = d.runs.find((r) => r.taskId === be.id)!;
    expect(basename(beRun.argv[0]!, '.mjs')).toBe('codex');
  });

  it('6: every task cycle stores a work report, check results and an Act decision', async () => {
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        // Twice: the run's own repair of its failing check (docs/decisions/0119) must fail too, so cycle 1 fails.
        turns.task('be', brokenGreet, {}, { times: 2 }),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
        turns.decide('rework'),
      ],
    });
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await full(s, issue.externalKey);
    for (const t of d.tasks)
      for (let cycle = 1; cycle <= t.cycle; cycle++) {
        const runs = d.runs.filter((r) => r.taskId === t.id && r.cycle === cycle);
        expect(
          runs.some((r) => r.output !== null),
          `${t.key} cycle ${cycle} report`,
        ).toBe(true);
        if (t.roleId !== 'reviewer')
          expect(
            d.checks.some((c) => c.taskId === t.id && c.cycle === cycle),
            `${t.key} cycle ${cycle} checks`,
          ).toBe(true);
        expect(
          d.decisions.some((x) => x.taskId === t.id && x.cycle === cycle),
          `${t.key} cycle ${cycle} decision`,
        ).toBe(true);
      }
    expect(d.tasks.find((t) => t.key === 'be')!.cycle).toBe(2);
  });

  it('7: the supervisor accepts, reworks, replans and escalates', async () => {
    // Docs/decisions/0114: a failed check goes to the supervisor's decision (R8), not to failure-class rules.
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.replan(featurePlan('2')),
          turns.task('be', brokenGreet, {}, { times: 2 }),
          turns.decide('rework'),
          turns.decide('replan', { reason: 'The plan cannot reach the goal with this task.' }),
          turns.task('be2', greetFiles),
          turns.task('qa2', edgeTest, {}, { cost_usd: 1 }),
          { when: { prompt_includes: '# Task rv2:' }, max_budget_stop: true },
        ],
      },
      { budgets: { per_work_item_usd: 0.6 } },
    );
    const s = stack;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'escalated');
    const d = await full(s, issue.externalKey);
    const actions = d.decisions.map((x) => `${x.action}:${x.ruleId}`);
    expect(actions).toEqual(expect.arrayContaining(['rework:R8', 'replan:R8', 'accept:R5', 'escalate:ENV']));
    expect(d.decisions.filter((x) => x.ruleId === 'R8').every((x) => x.decidedBy === 'supervisor')).toBe(
      true,
    );
    expect(d.plan?.version).toBe(2);
  });
  it('8: triage and acceptance use Jev, a failure goes to the supervisor, and Jev falls back when down', async () => {
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan(), 3),
        turns.task('be', brokenGreet, {}, { times: 2 }),
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
        turns.decide('rework'),
        {
          when: { prompt_includes: 'Answer the judgment questions for checkpoint intake.triage' },
          report: {
            kind: { value: 'docs', level: 'high' },
            readiness: { value: 4, level: 'high' },
            size: { value: 'XS', level: 'medium' },
            high_risk: { value: false, level: 'high' },
            area_frontend: { value: false, level: 'high' },
            area_backend: { value: false, level: 'high' },
            area_data: { value: false, level: 'high' },
            area_infra: { value: false, level: 'high' },
          },
        },
      ],
    });
    const s = stack;
    const first = await s.openIssue();
    await s.reach(first.externalKey, 'awaiting_approval');
    const d = await full(s, first.externalKey);
    for (const cp of ['intake.triage', 'check.acceptance'])
      expect(
        d.judgments.some((j) => j.checkpoint === cp && j.source === 'jev'),
        cp,
      ).toBe(true);
    // Docs/decisions/0114: the failed first attempt is classified by the supervisor's decision, not act.failure_class.
    const be = d.tasks.find((t) => t.key === 'be')!;
    expect(d.decisions).toContainEqual(
      expect.objectContaining({
        taskId: be.id,
        cycle: 1,
        action: 'rework',
        ruleId: 'R8',
        decidedBy: 'supervisor',
      }),
    );
    expect(d.judgments.some((j) => j.checkpoint === 'act.failure_class')).toBe(false);
    await s.app.request('POST', `/api/work-items/${d.item.id}/commands`, { command: 'approve' });
    await s.reach(first.externalKey, 'done');

    await s.jev.close();
    const second = await s.openIssue('Fix a typo in the README');
    await waitFor(
      async () => (await full(s, second.externalKey)).judgments.some((j) => j.source === 'llm_fallback'),
      { what: 'fallback judgment' },
    );
    const triage = (await full(s, second.externalKey)).judgments.find(
      (j) => j.checkpoint === 'intake.triage',
    )!;
    expect(triage).toMatchObject({ source: 'llm_fallback', route: 'auto' });
  });

  it('9: no SDK or LLM API — only the CLIs run agents, and Jev is the only model over HTTP', async () => {
    // Static: no LLM SDK in any manifest, no LLM API host in any source file.
    const FORBIDDEN =
      /^(@anthropic-ai\/(sdk|claude-agent-sdk|claude-code)|openai|@openai\/.+|@google\/(generative-ai|genai)|langchain|@langchain\/.+|ai|@ai-sdk\/.+|cohere-ai|@mistralai\/.+|ollama)$/;
    const manifests = [
      'package.json',
      ...['apps', 'packages', 'tools'].flatMap((d) =>
        readdirSync(join(ROOT, d)).map((p) => join(d, p, 'package.json')),
      ),
    ];
    for (const m of manifests) {
      let pkg: { dependencies?: object; devDependencies?: object };
      try {
        pkg = JSON.parse(readFileSync(join(ROOT, m), 'utf8'));
      } catch {
        continue;
      }
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
      expect(
        deps.filter((x) => FORBIDDEN.test(x)),
        m,
      ).toEqual([]);
    }
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        if (f === 'node_modules' || f === 'dist' || f === 'test') return [];
        return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx|mjs)$/.test(f) ? [p] : [];
      });
    const files = ['apps', 'packages', 'tools'].flatMap((d) => sources(join(ROOT, d)));
    expect(files.length).toBeGreaterThan(50);
    for (const f of files)
      expect(readFileSync(f, 'utf8'), f).not.toMatch(
        /api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com/,
      );

    // Runtime: every HTTP call the orchestrator makes during a run goes to Jev; agents are claude or codex.
    const hosts = new Set<string>();
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      hosts.add(new URL(input instanceof Request ? input.url : String(input)).host);
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      stack = await startStack(scratch, [], fullRun());
      const s = stack;
      const issue = await s.openIssue();
      await s.reach(issue.externalKey, 'awaiting_approval');
      expect([...hosts]).toEqual([new URL(s.jev.url).host]);
      const d = await full(s, issue.externalKey);
      expect(d.runs.length).toBeGreaterThan(0);
      for (const r of d.runs) expect(['claude', 'codex']).toContain(basename(r.argv[0]!, '.mjs'));
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('10: plans, tasks, schedules, scheduled jobs and internal work all appear in the tracker', async () => {
    stack = await startStack(
      scratch,
      [],
      fullRun(2),
      {
        schedules: [{ name: 'Nightly dependency check', cron: '0 2 * * *', playbook: 'deps-update' }],
      },
      { loops: { outboxMs: 100, outboxIntervalMs: 100, tickMs: 500, reconcileMs: 60_000, schedulesMs: 300 } },
    );
    const s = stack;
    const t = s.app.tracker;
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    await drained(s);
    // Plan: one plan comment; tasks: sub-issues; schedule: a milestone with a due date.
    const parent = t.issues.get(issue.externalId)!;
    expect(t.commentsOn(issue.externalId).filter((c) => parseMarker(c.body)?.kind === 'plan')).toHaveLength(
      1,
    );
    expect(parent.subIssues).toHaveLength(3);
    expect(t.milestones.get(parent.milestone!)!.dueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // A scheduled job opens its own issue before it runs.
    await s.app.ctx.db
      .update(schedules)
      .set({ nextRunAt: new Date(Date.now() - 1000) })
      .where(sql`${schedules.name} = 'Nightly dependency check'`);
    const scheduled = await waitFor(
      async () => [...t.issues.values()].find((i) => i.labels.includes('factory:scheduled')),
      { what: 'scheduled issue' },
    );
    expect(scheduled.title).toMatch(/^Nightly dependency check · /);

    // Internal work: the Monday calibration report is a factory:internal issue. It reports settled judgments
    // only, so the item is approved first: its triage judgment then has an outcome.
    const { item } = await full(s, issue.externalKey);
    await s.app.request('POST', `/api/work-items/${item.id}/commands`, { command: 'approve' });
    await s.reach(issue.externalKey, 'done');
    await maintenanceJob(
      s.app.ctx,
      { job: 'calibration', projectId: s.projectId, runAt: '2026-10-26T04:00:00Z' },
      new Date('2026-10-26T04:00:00Z'),
    );
    const internal = await waitFor(
      async () => [...t.issues.values()].find((i) => i.labels.includes('factory:internal')),
      { what: 'internal issue' },
    );
    expect(internal.title).toBe('Jev calibration report 2026-W44');
    expect(await workItemState(s.app, s.projectId, internal.externalKey)).toBeNull();
  });
});
