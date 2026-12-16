// Shared fixtures for the fake PDCA scenarios (M2, M3): plans, worker turns, the fake Jev and the app stack.
import type { FakeScenario } from '@factory/fake-harness';
import { type FakeJev, type FakeJevRule, choice, startFakeJev } from '@factory/fake-jev';
import { type TestApp, createTestApp, waitFor } from '@factory/orchestrator/testing';
import { greetFiles, report, sampleRepo, setupProject, useScenario, workItemState } from './helpers';

export const KINDS = ['feature', 'bug', 'idea', 'refactor', 'docs', 'ops', 'question', 'out_of_scope'];
export const CLASSES = [
  'implementation_bug',
  'wrong_plan',
  'missing_info',
  'flaky_environment',
  'out_of_scope',
];
const ac = (text: string) => [{ id: 'AC1', text, verify: 'test' as const }];

export type PlanTask = {
  key: string;
  role: string;
  depends_on: string[];
  allowed_paths: string[];
  title: string;
  /** A plan may name a harness for a task; null runs it on its role's harness (docs/decisions/0042). */
  harness?: 'claude_code' | 'codex' | null;
};
export function plan(tasks: PlanTask[]) {
  return {
    summary: 'Add greet() with tests and a review',
    assumptions: [],
    risks: [],
    needs_human_approval: false,
    no_change: null,
    investigate: null,
    tasks: tasks.map((t) => ({
      ...t,
      harness: t.harness ?? null,
      goal: t.title,
      acceptance: ac(t.title),
      estimate_minutes: 20,
    })),
  };
}

/** Feature plan: backend → tester → reviewer (every seed role runs on Claude Code, docs/decisions/0042). */
export const featurePlan = (suffix = '') =>
  plan([
    {
      key: `be${suffix}`,
      role: 'backend',
      title: 'Implement greet()',
      depends_on: [],
      allowed_paths: ['src/**', 'tests/**'],
    },
    {
      key: `qa${suffix}`,
      role: 'tester',
      title: 'Test greet() edge cases',
      depends_on: [`be${suffix}`],
      allowed_paths: ['tests/**'],
    },
    {
      key: `rv${suffix}`,
      role: 'reviewer',
      title: 'Review the change',
      depends_on: [`be${suffix}`, `qa${suffix}`],
      allowed_paths: [],
    },
  ]);

export const edgeTest = {
  'tests/greet-edge.test.js':
    "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from '../src/greet.js';\ntest('empty name', () => assert.equal(greet(''), 'Hello, !'));\n",
};
export const brokenGreet = {
  ...greetFiles,
  'src/greet.js': 'export const greet = (name) => `Hi ${name}`;\n',
};
const approve = { verdict: 'approve', summary: 'Small, tested change.', findings: [] };

export const turns = {
  plan: (p: object, times = 1) => ({ when: { prompt_includes: 'Mode: plan' }, times, report: p }),
  replan: (p: object) => ({ when: { prompt_includes: 'Mode: replan' }, report: p }),
  task: (
    key: string,
    files: Record<string, string>,
    over: Record<string, unknown> = {},
    extra: object = {},
  ) => ({
    when: { prompt_includes: `# Task ${key}:` },
    files,
    report: report({ files_changed: Object.keys(files), ...over }),
    ...extra,
  }),
  review: (key: string) => ({ when: { prompt_includes: `# Task ${key}:` }, report: approve }),
  /**
   * The supervisor's Act decision (R8; R14 when `mode` is recover). Since docs/decisions/0114 semantic failures go to
   * this agent decision instead of failure-class rules, and its schema requires the assessment.
   */
  decide: (
    action: 'accept' | 'rework' | 'retry' | 'replan' | 'escalate',
    over: Partial<Record<'reason' | 'rework_instructions' | 'question_for_human', string | null>> = {},
    o: { times?: number; mode?: 'decide' | 'recover' } = {},
  ) => ({
    when: { prompt_includes: `Mode: ${o.mode ?? 'decide'}` },
    times: o.times ?? 1,
    report: decision(action, over),
  }),
};

/** The assessment every supervisor decision carries (docs/decisions/0114; required by its decide schema). */
export const ASSESSMENT = {
  goal_gap: 'The latest attempt does not yet meet every criterion.',
  observed_change: 'The task produced a new candidate.',
  next_action: 'Decide the next step from the recorded evidence.',
  expected_evidence: 'The configured checks on the next candidate.',
};

/** A Decision report in the current schema, with its assessment. */
export function decision(
  action: 'accept' | 'rework' | 'retry' | 'replan' | 'escalate',
  over: Partial<Record<'reason' | 'rework_instructions' | 'question_for_human', string | null>> = {},
) {
  return {
    action,
    reason: `The supervisor decides to ${action}.`,
    rework_instructions: action === 'rework' ? 'Fix the failing check and rerun it.' : null,
    question_for_human: null,
    investigate: null,
    assessment: { ...ASSESSMENT, next_action: `Decide ${action}.` },
    ...over,
  };
}

export type Detail = {
  item: { id: string; state: string; kind: string | null; budgetUsd: string | null };
  tasks: Array<{ id: string; key: string; state: string; cycle: number }>;
  decisions: Array<{
    taskId: string | null;
    ruleId: string | null;
    action: string;
    decidedBy: string;
    reason: string;
  }>;
  judgments: Array<{ checkpoint: string; source: string }>;
  runs: Array<{
    id: string;
    kind: string;
    roleId: string;
    roleVersion: number;
    status: string;
    harness: string;
    argv: string[];
  }>;
  plan: { version: number } | null;
  trackerLinks: Array<{ entityType: string; entityId: string; externalId: string }>;
};

export type Stack = {
  app: TestApp;
  jev: FakeJev;
  remote: string;
  projectId: string;
  bindingId: string;
  stop(): Promise<void>;
  openIssue(title?: string): Promise<{ externalId: string; externalKey: string }>;
  detail(key: string): Promise<Detail>;
  reach(key: string, state: string, timeoutMs?: number): Promise<unknown>;
  reconcile(): Promise<unknown>;
};

/** Fake Jev (scenario rules first: it answers with the first match), fake harness scenario, app and project. */
export async function startStack(
  scratch: string,
  rules: FakeJevRule[],
  scenario: FakeScenario,
  over: Record<string, unknown> = {},
  appOver: Parameters<typeof createTestApp>[0] = {},
  provider: 'github' | 'linear' = 'github',
): Promise<Stack> {
  const jev = await startFakeJev({
    // Docs/decisions/0066: a medium-sized issue by default (the fake answers the first option, XS, otherwise), so the
    // scenarios keep their playbook chains; the small-issue path is tested on its own.
    rules: [
      ...rules,
      {
        checkpoint: 'intake.triage',
        answers: { high_risk: { noul: 0.05 }, size: choice(['XS', 'S', 'M', 'L', 'XL'], 'M', 0.9) },
      },
    ],
  });
  useScenario(scratch, scenario);
  const remote = sampleRepo();
  const app = await createTestApp({ ...appOver, env: { FACTORY_FAKE_JEV_URL: jev.url, ...appOver.env } });
  await app.start('all');
  const { projectId, bindingId } = await setupProject(app, remote, over, provider);
  const reconcile = () => app.request('POST', `/api/bindings/${bindingId}/reconcile`);
  const detail = async (key: string): Promise<Detail> => {
    const items = (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{
      id: string;
      externalKey: string;
    }>;
    const id = items.find((i) => i.externalKey === key)!.id;
    return (await app.request('GET', `/api/work-items/${id}`)).json as Detail;
  };
  return {
    app,
    jev,
    remote,
    projectId,
    bindingId,
    reconcile,
    detail,
    async stop() {
      await app.stop();
      await jev.close();
    },
    async openIssue(title = 'Add a greet function') {
      const issue = app.tracker.openIssue({
        title,
        body: 'greet(name) returns "Hello, <name>!". A test proves it.',
        labels: ['factory'],
        author: 'alice',
      });
      await reconcile();
      return issue;
    },
    reach: (key, state, timeoutMs = 120_000) =>
      waitFor(async () => (await workItemState(app, projectId, key)) === state, { what: state, timeoutMs }),
  };
}
