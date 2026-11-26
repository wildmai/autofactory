import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from '@factory/contracts';
import type { FakeScenario } from '@factory/fake-harness';
import type { TestApp } from '@factory/orchestrator/testing';
import { waitFor } from '@factory/orchestrator/testing';
import { bareRemote } from '@factory/workspace/testing';

/** A tiny Node project standing in for the sandbox repository (section 18). */
export function sampleRepo(): string {
  return bareRemote({
    'README.md': '# sample\n',
    'package.json': JSON.stringify(
      { name: 'sample', private: true, type: 'module', scripts: { test: 'node --test tests/*.test.js' } },
      null,
      2,
    ),
    'src/math.js': 'export const add = (a, b) => a + b;\n',
    'tests/math.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../src/math.js';\ntest('adds', () => assert.equal(add(1, 2), 3));\n",
  });
}

export const report = (over: Record<string, unknown> = {}) => ({
  status: 'done',
  summary: 'Added greet() with a test',
  files_changed: ['src/greet.js', 'tests/greet.test.js'],
  commands_run: [{ cmd: 'node --test tests/*.test.js', exit_code: 0 }],
  acceptance: [
    {
      id: 'AC1',
      met: !over.status || over.status === 'done',
      evidence:
        over.status && over.status !== 'done'
          ? 'The criterion still needs a decision or evidence.'
          : 'tests/greet.test.js passes',
    },
  ],
  open_questions: [],
  risks: [],
  follow_ups: [],
  wait: null,
  findings: [],
  ...over,
});

export const greetFiles = {
  'src/greet.js': 'export const greet = (name) => `Hello, ${name}!`;\n',
  'tests/greet.test.js':
    "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from '../src/greet.js';\ntest('greets', () => assert.equal(greet('Ava'), 'Hello, Ava!'));\n",
};

export function useScenario(dir: string, s: FakeScenario): string {
  const p = join(dir, `scenario-${Math.random().toString(36).slice(2)}.json`);
  const parentPlans = s.turns
    .map((turn) => turn.report)
    .filter(
      (report): report is Plan =>
        !!report && typeof report === 'object' && Array.isArray((report as Plan).tasks),
    );
  // Scenarios using the fixed walking-skeleton supervisor have one known task and no scripted parent plan.
  if (!parentPlans.length)
    parentPlans.push({
      summary: 'Implement the walking-skeleton task',
      assumptions: [],
      risks: [],
      needs_human_approval: false,
      no_change: null,
      investigate: null,
      tasks: [
        {
          key: 'impl',
          role: 'backend',
          harness: null,
          title: 'Implement the issue',
          goal: 'Implement the requested behavior with its test.',
          depends_on: [],
          allowed_paths: ['src/**', 'tests/**', 'docs/**'],
          acceptance: [
            { id: 'AC1', text: 'The requested behavior is implemented and verified.', verify: 'test' },
          ],
          estimate_minutes: 10,
        },
      ],
    });
  const taskPlans = parentPlans.flatMap((plan) =>
    plan.tasks.map((task) => ({
      when: { prompt_includes: `Mode: task execution ${task.key}\n` },
      times: 100,
      report: {
        ...plan,
        no_change: null,
        investigate: null,
        tasks: [{ ...task, key: 'step1', harness: null, depends_on: [], estimate_minutes: 10 }],
      },
    })),
  );
  const explicit = s.turns.filter(
    (turn) =>
      turn.when?.prompt_includes?.startsWith('Mode: task TODO') ||
      turn.when?.prompt_includes?.startsWith('Mode: task execution ') ||
      turn.when?.prompt_includes?.startsWith('Correct the rejected execution plan.'),
  );
  const rest = s.turns.filter((turn) => !explicit.includes(turn));
  const corrections = [...explicit, ...taskPlans].flatMap((turn) => {
    const match = turn.when?.prompt_includes;
    const report = turn.report as Plan | undefined;
    return match?.startsWith('Mode: task execution ') && Array.isArray(report?.tasks)
      ? [
          {
            ...turn,
            when: {
              ...turn.when,
              prompt_includes: match.replace('Mode: task execution ', 'Mode: task TODO plan '),
            },
          },
        ]
      : [];
  });
  writeFileSync(
    p,
    JSON.stringify({
      turns: [
        ...explicit,
        ...corrections,
        ...taskPlans,
        {
          when: { prompt_includes: 'Mode: task TODO plan verification' },
          times: 100,
          report: {
            verdict: 'approve',
            summary: 'The steps cover the original behavior with verifiable outputs.',
            findings: [],
          },
        },
        {
          when: { prompt_includes: 'Mode: task TODO verification' },
          times: 100,
          report: {
            verdict: 'approve',
            summary: 'Observed checks and candidate establish this step.',
            findings: [],
          },
        },
        ...rest,
      ].map((turn) => {
        const report = turn.report;
        return turn.when?.prompt_includes?.startsWith('Mode: task execution ') &&
          report &&
          typeof report === 'object' &&
          !('result' in report)
          ? { ...turn, report: { result: report } }
          : turn;
      }),
    }),
  );
  process.env.FAKE_SCENARIO = p;
  return p;
}

export function projectConfig(remote: string, over: Record<string, unknown> = {}) {
  return {
    project: { slug: 'sandbox', name: 'Sandbox', timezone: 'UTC', default_branch: 'main' },
    bindings: { github: { owner: 'acme', repo: 'sandbox' }, repo_url: remote },
    checks: { test: 'node --test tests/*.test.js' },
    harnesses: { claude_code: { pinned_version: '2.1.326' }, codex: { pinned_version: null } },
    ...over,
    // Docs/decisions/0029 and 0048: the checker and preference learning are off unless a test turns them on, so other
    // scenarios script no checker or learn turn.
    policies: {
      checker: false,
      learn_preferences: false,
      ...(over.policies as Record<string, unknown> | undefined),
    },
  };
}

/** Creates the project and a verified GitHub binding against the app's fake tracker. */
export async function setupProject(
  app: TestApp,
  remote: string,
  over: Record<string, unknown> = {},
  provider: 'github' | 'linear' = 'github',
) {
  const config =
    provider === 'github'
      ? projectConfig(remote, over)
      : projectConfig(remote, { bindings: { linear: { team_key: 'FAKE' }, repo_url: remote }, ...over });
  const project = (await app.request('POST', '/api/projects', { config })).json as { id: string };
  const binding = (
    await app.request('POST', `/api/projects/${project.id}/bindings/${provider}`, {
      token: provider === 'github' ? 'ghp_test' : 'lin_api_test',
    })
  ).json as { id: string };
  await waitFor(
    async () => {
      const list = (await app.request('GET', '/api/projects')).json as Array<{
        bindings: Array<{ status: string }>;
      }>;
      return list[0]?.bindings[0]?.status === 'verified';
    },
    { what: 'binding verified' },
  );
  return { projectId: project.id, bindingId: binding.id };
}

export async function workItemState(app: TestApp, projectId: string, key: string): Promise<string | null> {
  const items = (await app.request('GET', `/api/projects/${projectId}/work-items`)).json as Array<{
    externalKey: string;
    state: string;
  }>;
  return items.find((i) => i.externalKey === key)?.state ?? null;
}

export function remoteBranches(remote: string): string {
  return execFileSync('git', ['ls-remote', '--heads', remote]).toString();
}

export function remoteFile(remote: string, ref: string, path: string): string {
  return execFileSync('git', ['--git-dir', remote, 'show', `${ref}:${path}`]).toString();
}
