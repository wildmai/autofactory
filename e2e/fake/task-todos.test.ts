import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAgainst } from '@factory/contracts';
import { sql } from '@factory/db';
import { choice } from '@factory/fake-jev';
import { waitFor } from '@factory/orchestrator/testing';
import { afterEach, expect, it } from 'vitest';
import { taskMemory } from '../../apps/orchestrator/src/task-memory';
import { greetFiles, report } from './helpers';
import { KINDS, type Stack, edgeTest, featurePlan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'todo-e2e-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});
const parent = featurePlan();
const step = (key: string, depends_on: string[] = []) => ({
  ...parent.tasks[0]!,
  key,
  depends_on,
  estimate_minutes: 10,
});
const execution = (key: string, files: Record<string, string>, extra: object = {}) => ({
  ...turns.task('be', files, {}, extra),
  when: { prompt_includes: `Execute only step ${key}.` },
});
const stop = {
  when: { prompt_includes: 'Mode: decide' },
  report: {
    action: 'escalate',
    reason: 'Review the failed TODO.',
    rework_instructions: null,
    question_for_human: 'Resolve the reported TODO error.',
    investigate: null,
  },
};

it.each(['claude_code', 'codex'] as const)(
  'executes a small issue directly through %s without a TODO plan or internal review',
  async (harness) => {
    const one = { ...parent, tasks: [{ ...parent.tasks[0]!, harness }] };
    stack = await startStack(
      scratch,
      [
        {
          checkpoint: 'intake.triage',
          answers: {
            high_risk: { noul: 0.05 },
            size: choice(['XS', 'S', 'M', 'L', 'XL'], 'S', 0.9),
            area_backend: { noul: 0.95 },
            area_frontend: { noul: 0.05 },
            area_data: { noul: 0.05 },
            area_infra: { noul: 0.05 },
          },
        },
      ],
      {
        turns: [
          { when: { prompt_includes: '## Single-area execution' }, report: one },
          {
            when: { prompt_includes: 'Mode: task execution be\n' },
            files: greetFiles,
            report: {
              result: report({
                files_changed: Object.keys(greetFiles),
                wait: harness === 'claude_code' ? {} : null,
                ...(harness === 'claude_code'
                  ? { acceptance: [{ id: 'AC-other', met: true, evidence: 'Behavioral test passes.' }] }
                  : {}),
              }),
            },
          },
          {
            when: { resume: true, prompt_includes: 'Allowed IDs:' },
            report: { result: report({ files_changed: Object.keys(greetFiles) }) },
          },
          {
            when: { prompt_includes: 'already ran the full checks on this merged commit' },
            report: report({ acceptance: [{ id: 'ISSUE', met: true, evidence: 'Behavioral test passes.' }] }),
          },
        ],
      },
      { policies: { checker: true } },
    );
    const adapter = stack.app.ctx.harnesses[harness];
    const run = adapter.run.bind(adapter);
    let workerCalls = 0;
    adapter.run = async (req, publish, signal) => {
      if (req.role.id === 'backend') {
        workerCalls++;
        expect(req.briefingOnly).toBe(false);
        expect(req.role.skills).toEqual([]);
        expect(req.outputSchema).toMatchObject({ title: 'TaskExecution', type: 'object' });
      }
      return run(req, publish, signal);
    };
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const detail = await stack.detail(issue.externalKey);
    expect(detail.tasks.map((task) => [task.key, task.state])).toEqual([['be', 'accepted']]);
    const todo =
      await stack.app.ctx.db.execute(sql`select type from events where work_item_id=${detail.item.id}
    and type in ('task.todo.planned','task.todo.started','task.todo.verified')`);
    expect(todo.rows).toEqual([]);
    expect(workerCalls).toBe(1);
  },
);

it.each([0, 1])('uses Factory command evidence in a single-area medium issue (exit %i)', async (exit) => {
  const build = `node -e "process.exit(${exit})"`;
  const one = {
    ...parent,
    tasks: [
      {
        ...parent.tasks[0]!,
        acceptance: [...parent.tasks[0]!.acceptance, { id: 'AC2', text: `\`${build}\``, verify: 'command' }],
      },
    ],
  };
  stack = await startStack(
    scratch,
    [
      {
        checkpoint: 'intake.triage',
        answers: {
          kind: choice(KINDS, 'feature', 0.95),
          size: choice(['XS', 'S', 'M', 'L', 'XL'], 'M', 0.9),
          high_risk: { noul: 0.05 },
          area_backend: { noul: 0.95 },
          area_frontend: { noul: 0.05 },
          area_data: { noul: 0.05 },
          area_infra: { noul: 0.05 },
        },
      },
    ],
    {
      turns: [
        { when: { prompt_includes: '## Single-area execution' }, report: one },
        {
          when: { prompt_includes: 'Mode: task execution be\n' },
          files: greetFiles,
          report: { result: report({ commands_run: [] }) },
        },
        {
          when: { prompt_includes: 'already ran the full checks on this merged commit' },
          report: report({ acceptance: [{ id: 'ISSUE', met: true, evidence: 'greet() works.' }] }),
        },
        {
          ...stop,
          report: {
            ...stop.report,
            action: 'accept',
            reason: 'The proposed change looks ready.',
            question_for_human: null,
            assessment: {
              goal_gap: 'The required build failed.',
              observed_change: 'The candidate implements greet().',
              next_action: 'Accept the candidate.',
              expected_evidence: 'The build check must still enforce its result.',
            },
          },
        },
      ],
    },
    { policies: { checker: true }, checks: { build } },
  );
  const s = stack;
  const adapter = s.app.ctx.harnesses.claude_code;
  const run = adapter.run.bind(adapter);
  adapter.run = (req, publish, signal) => {
    if (req.role.id === 'backend' && req.prompt.includes('Mode: task execution be\n'))
      expect(req.prompt).toContain('Factory will verify these command-only criteria');
    return run(req, publish, signal);
  };
  const issue = await s.openIssue();
  if (exit === 0) await s.reach(issue.externalKey, 'awaiting_approval');
  else
    await waitFor(async () => (await s.detail(issue.externalKey)).decisions.length > 0, {
      what: 'Act after a failed check',
    });
  const detail = await s.detail(issue.externalKey);
  expect(detail.tasks.map((task) => task.key)).toEqual(['be']);
  const worker = detail.runs.find((run) => run.roleId === 'backend' && run.status === 'succeeded');
  expect(worker).toBeDefined();
  const row = await s.app.ctx.db.execute<{ output: { acceptance: unknown[]; commands_run: unknown[] } }>(
    sql`select output from runs where id = ${worker!.id}`,
  );
  expect(row.rows[0]!.output.commands_run).toEqual([]);
  expect(row.rows[0]!.output.acceptance).toContainEqual({
    id: 'AC2',
    met: exit === 0,
    evidence: expect.stringContaining(build),
  });
  expect(detail.decisions.some((decision) => decision.action === 'accept')).toBe(exit === 0);
  if (exit === 1) expect(detail.decisions[0]?.reason).toContain('a required check failed');
  expect(detail.runs.some((run) => run.kind === 'checker')).toBe(exit === 0);
});

it('recovers a malformed completed probe from its own observed command and still requires independent review', async () => {
  const probe = {
    ...step('probe'),
    allowed_paths: [],
    acceptance: [{ id: 'AC1', verify: 'command', text: 'Confirm the runtime is present.' }],
  };
  const probeReport = report({
    files_changed: [],
    commands_run: [{ cmd: 'node --version', exit_code: 0 }],
    acceptance: [{ id: 'AC1', met: true, evidence: 'Runtime probe returned ok.' }],
  });
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...parent, tasks: [probe, step('implement', ['probe'])] },
      },
      execution(
        'probe',
        {},
        {
          events: [{ type: 'tool', name: 'Bash', input: { command: 'node --version' } }],
          report: probeReport,
        },
      ),
      { when: { prompt_includes: 'Mode: recover current TODO report' }, report: probeReport },
      execution('implement', greetFiles),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const adapter = stack.app.ctx.harnesses.claude_code;
  const run = adapter.run.bind(adapter);
  let workers = 0;
  let recoveries = 0;
  let independentlyReviewed = false;
  adapter.run = async (req, publish, signal) => {
    const result = await run(req, publish, signal);
    if (req.prompt.includes('Execute only step probe.')) {
      workers++;
      return {
        ...result,
        status: 'invalid_output',
        error: 'invalid step wait',
        output: { ...probeReport, wait: { minutes: 1, reason: 'No external prerequisite.' } },
      };
    }
    if (req.prompt.includes('Mode: recover current TODO report')) {
      recoveries++;
      expect(req.briefingOnly).toBe(true);
      expect(
        validateAgainst(req.outputSchema, {
          ...probeReport,
          acceptance: [{ id: 'AC1-1', met: true, evidence: 'Renamed original criterion' }],
        }).ok,
      ).toBe(false);
      expect(req.prompt).toContain('"output":"ok"');
    }
    if (
      req.prompt.includes('Mode: task TODO verification') &&
      req.prompt.includes('"key":"probe"') &&
      req.prompt.includes('"output":"ok"')
    )
      independentlyReviewed = true;
    return result;
  };
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'escalated');
  const { item } = await stack.detail(issue.externalKey);
  await stack.app.request('POST', `/api/work-items/${item.id}/commands`, { command: 'retry', args: [] });
  await stack.reach(issue.externalKey, 'awaiting_approval');
  expect({ workers, recoveries, independentlyReviewed }).toEqual({
    workers: 1,
    recoveries: 1,
    independentlyReviewed: true,
  });
});

it('compares step checkpoints on timeout and recovers an older report across an empty attempt', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...parent, tasks: [step('implement')] },
      },
      { ...execution('implement', {}), times: 2 },
      execution('implement', greetFiles),
      {
        when: { prompt_includes: 'Mode: recover' },
        report: {
          action: 'retry',
          reason: 'Use the recorded probe to implement the assigned behavior.',
          rework_instructions: null,
          question_for_human: null,
          investigate: null,
        },
      },
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const adapter = stack.app.ctx.harnesses.claude_code;
  const run = adapter.run.bind(adapter);
  const prompts: string[] = [];
  adapter.run = async (req, publish, signal) => {
    const result = await run(req, publish, signal);
    if (!req.prompt.includes('Execute only step implement.')) return result;
    prompts.push(req.prompt);
    if (prompts.length > 2) return result;
    if (prompts.length === 2) {
      // Old executors stored an incomplete report as succeeded when a minor finding bypassed the checkpoint.
      await stack!.app.ctx.db.execute(sql`update runs set status='succeeded' where status='timeout'
        and output->'acceptance'->0->>'evidence'='candidate-probe-101'`);
    }
    return {
      ...result,
      status: 'timeout',
      error: 'timed out before report',
      output:
        prompts.length === 1
          ? report({
              status: 'partial',
              acceptance: [{ id: 'AC1', met: false, evidence: 'candidate-probe-101' }],
            })
          : null,
    };
  };
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  const d = await stack.detail(issue.externalKey);
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain('candidate-probe-101');
  expect(prompts[2]).toContain('## The team');
  expect(prompts[2]).not.toContain('## Rework:');
  const backend = d.tasks.find((t) => t.key === 'be')!;
  expect(d.decisions.filter((x) => x.taskId === backend.id).map((x) => x.ruleId)).toEqual([
    'R2',
    'R14',
    'R5',
  ]);
});

it.each([false, true])(
  'resumes the first unverified TODO and preserves its predecessor (missing session %s)',
  async (missingSession) => {
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(parent),
        {
          when: { prompt_includes: 'Mode: task execution be\n' },
          report: { ...parent, tasks: [step('parse'), step('edge', ['parse'])] },
        },
        execution('parse', greetFiles),
        execution('edge', {}, { exit_code: 1, is_error: true, report: null }),
        execution('edge', edgeTest),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const adapter = stack.app.ctx.harnesses.claude_code;
    const run = adapter.run.bind(adapter);
    let edgeSnapshots = 0;
    let missingLookups = 0;
    let sharedFile = '';
    const contexts: Array<{ prompt: string; cwd: string; session?: string; cost?: number }> = [];
    adapter.run = async (req, publish, signal) => {
      if (req.briefingOnly) expect(req.resumeSessionId).toBeUndefined();
      if (
        missingSession &&
        req.prompt.includes('Execute only step edge.') &&
        req.resumeSessionId &&
        missingLookups++ === 0
      ) {
        expect(req.resumeSessionCostUsd).toBe(0.01);
        return {
          status: 'failed',
          error: 'No conversation found with session ID',
          output: null,
          sessionId: req.resumeSessionId,
          exitCode: 1,
          validationErrors: [],
          argv: [],
          transcriptPath: '',
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, costSource: 'reported' },
        };
      }
      if (req.prompt.includes('Execute only step edge.')) {
        contexts.push({
          prompt: req.prompt,
          cwd: req.cwd,
          session: req.resumeSessionId,
          cost: req.resumeSessionCostUsd,
        });
        sharedFile = join(req.memoryDir!, 'plan.json');
        const shared = JSON.parse(readFileSync(sharedFile, 'utf8'));
        const backend = shared.tasks.find((t: { key: string }) => t.key === 'be');
        const own = JSON.parse(readFileSync(backend.memory, 'utf8'));
        expect(backend.progress).toEqual({ verified: 1, total: 2, current: 'edge' });
        expect(shared.tasks.find((t: { key: string }) => t.key === 'qa').dependsOn).toEqual(['be']);
        expect(own.steps.map((s: { key: string; state: string }) => [s.key, s.state])).toEqual([
          ['parse', 'verified'],
          ['edge', 'current'],
        ]);
        expect(own.planId).toBe(shared.planId);
        expect(own.executionPlan.tasks.map((s: { key: string }) => s.key)).toEqual(['parse', 'edge']);
        expect(own.revision).toBe(shared.revision);
        expect(own.verifiedEvidence[0]).toMatchObject({
          key: 'parse',
          acceptance: [{ id: 'AC1', met: true }],
        });
        expect(sharedFile.startsWith(req.cwd)).toBe(false);
        expect(req.prompt.match(/## The team/g)).toHaveLength(1);
        edgeSnapshots++;
      }
      return run(req, publish, signal);
    };
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const detail = (
      await stack.app.request('GET', `/api/work-items/${(await stack.detail(issue.externalKey)).item.id}`)
    ).json as {
      taskTodos: Array<{ taskId: string; type: string; data: { key?: string; plan?: object } }>;
    };
    const backend = (await stack.detail(issue.externalKey)).tasks.find((t) => t.key === 'be')!;
    const ledger = detail.taskTodos.filter((e) => e.taskId === backend.id);
    expect(ledger.filter((e) => e.type === 'task.todo.planned')).toHaveLength(1);
    expect(ledger.filter((e) => e.type === 'task.todo.verified').map((e) => e.data.key)).toEqual([
      'parse',
      'edge',
    ]);
    expect(ledger.filter((e) => e.type === 'task.todo.started').map((e) => e.data.key)).toEqual([
      'parse',
      'edge',
      'edge',
    ]);
    expect(edgeSnapshots).toBe(2);
    expect(contexts[0]!.session).toBeUndefined();
    if (missingSession) {
      expect(missingLookups).toBe(1);
      expect(contexts[1]!.session).toBeUndefined();
    } else {
      expect(contexts[1]!.session).toBeTruthy();
      expect(contexts[1]!.cost).toBe(0.01);
    }
    expect(contexts[0]!.prompt).toContain(`Candidate working directory ${contexts[0]!.cwd}`);
    expect(contexts[0]!.prompt).toContain('First output checkpoint');
    expect(contexts[1]!.prompt).toContain('Last attempt for your current TODO');
    await expect
      .poll(() => JSON.parse(readFileSync(sharedFile, 'utf8')).workItem.state, { timeout: 10_000 })
      .toBe('awaiting_approval');
    const final = JSON.parse(readFileSync(sharedFile, 'utf8'));
    expect(final.tasks.map((t: { state: string }) => t.state)).toEqual(['accepted', 'accepted', 'accepted']);
    await Promise.all(final.tasks.map((t: { id: string }) => taskMemory(stack!.app.ctx, { taskId: t.id })));
    rmSync(sharedFile);
    await taskMemory(stack.app.ctx, { workItemId: final.workItem.id });
    expect(
      JSON.parse(readFileSync(sharedFile, 'utf8')).tasks.find((t: { key: string }) => t.key === 'be')
        .progress,
    ).toEqual({ verified: 2, total: 2, current: null });
    await stack.app.ctx.db.execute(sql`update tasks set cycle=cycle+1 where id=${backend.id}`);
    const memory = await taskMemory(stack.app.ctx, { taskId: backend.id });
    const next = JSON.parse(readFileSync(memory!.own!, 'utf8'));
    expect(next.verifiedEvidence).toEqual([]);
    expect(next.historicalEvidence.map((e: { key: string }) => e.key)).toEqual(['parse', 'edge']);
  },
);

it('retries interrupted independent verification on the unchanged candidate without redoing implementation', async () => {
  stack = await startStack(scratch, [], {
    turns: [turns.plan(parent), turns.task('be', greetFiles), turns.task('qa', edgeTest), turns.review('rv')],
  });
  const adapter = stack.app.ctx.harnesses.claude_code;
  const run = adapter.run.bind(adapter);
  let executions = 0;
  let verifications = 0;
  adapter.run = async (req, publish, signal) => {
    if (req.role.id === 'backend' && req.prompt.includes('Mode: task TODO execution')) executions++;
    const result = await run(req, publish, signal);
    if (
      req.role.id === 'backend' &&
      req.prompt.includes('Mode: task TODO verification') &&
      ++verifications === 1
    )
      return { ...result, status: 'timeout', error: 'verification timed out', output: null };
    return result;
  };
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  expect(executions).toBe(1);
  expect(verifications).toBe(2);
});

it('rejects incomplete acceptance coverage before any implementation turn', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        times: 100,
        report: { ...parent, tasks: [{ ...step('parse'), acceptance: [] }] },
      },
      execution('parse', greetFiles),
      stop,
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'escalated');
  const detail = await stack.detail(issue.externalKey);
  expect(detail.decisions.at(-1)?.reason).toContain('Review the failed TODO');
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ type: string; data: { correcting?: boolean; repeated?: boolean } }>;
  };
  expect(response.taskTodos.some((e) => e.type === 'task.todo.rejected')).toBe(true);
  expect(response.taskTodos.some((e) => e.type === 'task.todo.started')).toBe(false);
  const rejected = response.taskTodos.filter((e) => e.type === 'task.todo.rejected');
  expect(rejected).toHaveLength(2);
  expect(rejected.at(-1)?.data).toMatchObject({ correcting: false, repeated: true });
});

it('rejects a structurally valid TODO whose independent plan review finds weakened requirements', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task TODO plan verification' },
        times: 100,
        report: {
          verdict: 'request_changes',
          summary: 'The plan replaces the requested behavior with reading.',
          findings: [
            {
              severity: 'major',
              file: 'src/greet.js',
              line: null,
              title: 'Weakened AC1',
              detail: 'Plan an implementation and a test.',
              criterion_id: 'AC1',
            },
          ],
        },
      },
      execution('parse', greetFiles),
      stop,
    ],
  });
  const decisionDirectories: string[] = [];
  const adapter = stack.app.ctx.harnesses.claude_code;
  const run = adapter.run.bind(adapter);
  adapter.run = (req, onEvent, signal) => {
    if (req.role.id === 'supervisor' && req.prompt.includes('Mode: decide'))
      decisionDirectories.push(req.cwd);
    return run(req, onEvent, signal);
  };
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'escalated');
  const detail = await stack.detail(issue.externalKey);
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ type: string }>;
  };
  expect(response.taskTodos.some((e) => e.type === 'task.todo.rejected')).toBe(true);
  expect(response.taskTodos.some((e) => e.type === 'task.todo.started')).toBe(false);
  const backend = detail.tasks.find((task) => task.key === 'be') as (typeof detail.tasks)[number] & {
    worktreePath: string;
  };
  expect(backend.worktreePath).toBeTruthy();
  expect(decisionDirectories).toEqual([backend.worktreePath]);
});

it('repairs a conflicting investigation branch inside the same run before implementation', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: {
          ...parent,
          tasks: [step('parse')],
          investigate: { role: 'backend', request: 'Probe the test environment first.' },
        },
      },
      {
        when: { resume: true, prompt_includes: '/investigate must be null' },
        report: { result: { ...parent, tasks: [step('parse')] } },
      },
      execution('parse', greetFiles),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  const detail = await stack.detail(issue.externalKey);
  const backend = detail.tasks.find((t) => t.key === 'be')!;
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ taskId: string; runId: string; type: string; data: { errors?: string[] } }>;
  };
  const ledger = response.taskTodos.filter((e) => e.taskId === backend.id);
  expect(ledger.filter((e) => e.type === 'task.todo.rejected')).toHaveLength(0);
  expect(ledger.filter((e) => e.type === 'task.todo.planned')).toHaveLength(1);
  expect(detail.runs.find((run) => run.roleId === 'backend')?.argv).toContain('--resume');
  expect(ledger.filter((e) => e.type === 'task.todo.started')).toHaveLength(1);
});

it('feeds semantic findings back to the planner and rechecks the corrected plan', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task TODO plan verification' },
        report: {
          verdict: 'request_changes',
          summary: 'AC1 needs executable behavior and its test.',
          findings: [
            {
              severity: 'major',
              file: 'src/greet.js',
              line: null,
              title: 'Missing behavior',
              detail: 'Implement greet and assert its output.',
              criterion_id: 'AC1',
            },
          ],
        },
      },
      {
        when: { prompt_includes: 'Correct the rejected execution plan.' },
        report: { ...parent, tasks: [step('parse')] },
      },
      execution('parse', greetFiles),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  const detail = await stack.detail(issue.externalKey);
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ type: string; data: { review?: { findings: unknown[] } } }>;
  };
  expect(response.taskTodos.find((e) => e.type === 'task.todo.rejected')?.data.review?.findings).toHaveLength(
    1,
  );
  expect(response.taskTodos.some((e) => e.type === 'task.todo.planned')).toBe(true);
});

it('repairs an empty rejection in the reviewing agent before asking the planner to change work', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task TODO plan verification' },
        report: { verdict: 'request_changes', summary: 'placeholder2', findings: [] },
      },
      {
        when: { prompt_includes: 'failed the required exit gate' },
        report: {
          verdict: 'approve',
          summary: 'The steps cover the original behavior with observable tests.',
          findings: [],
        },
      },
      turns.task('be', greetFiles),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval', 40_000);
  const detail = await stack.detail(issue.externalKey);
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ type: string }>;
  };
  expect(response.taskTodos.some((event) => event.type === 'task.todo.rejected')).toBe(false);
  expect(detail.runs.filter((run) => run.roleId === 'backend')).toHaveLength(1);
});

it('corrects a completed step reported as a parent-level partial wait inside its agent session', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      turns.task('be', greetFiles, {
        status: 'partial',
        wait: { minutes: 5, reason: 'Continue the next TODO.' },
      }),
      {
        when: { prompt_includes: 'failed the required exit gate' },
        report: report(),
      },
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval', 40_000);
  const detail = await stack.detail(issue.externalKey);
  expect(detail.runs.filter((run) => run.roleId === 'backend')).toHaveLength(1);
  expect(detail.tasks.find((task) => task.key === 'be')?.cycle).toBe(1);
});

it('runs changed test files for an intermediate step and the full suite once for the final candidate', async () => {
  const one = { ...parent, tasks: [parent.tasks[0]!] };
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(one),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...one, tasks: [step('implement'), step('extend', ['implement'])] },
      },
      execution('implement', greetFiles),
      execution('extend', edgeTest),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval', 40_000);
  const detail = await stack.detail(issue.externalKey);
  const verified = await stack.app.ctx.db.execute<{ data: { checks: unknown[] } }>(
    sql`select data from events where work_item_id=${detail.item.id} and type='task.todo.verified' order by id`,
  );
  expect(verified.rows).toHaveLength(2);
  expect(verified.rows[0]!.data.checks).toContainEqual(
    expect.objectContaining({
      name: 'test',
      ok: true,
      required: true,
      detail: expect.objectContaining({ scope: 'focused', command: 'node --test "./tests/greet.test.js"' }),
    }),
  );
  expect(verified.rows[1]!.data.checks).toContainEqual(
    expect.objectContaining({ name: 'test', ok: true, detail: expect.objectContaining({ scope: 'full' }) }),
  );
  const checked = await stack.app.ctx.db.execute<{ detail: { cached?: boolean } }>(
    sql`select detail from checks where task_id=${detail.tasks[0]!.id} and name='test'`,
  );
  expect(checked.rows[0]!.detail.cached).toBe(true);
});

it('defers the full suite during a command-only probe and reuses the final candidate test result', async () => {
  const marker = join(scratch, `suite-${Date.now()}.log`).replaceAll('\\', '/');
  const one = { ...parent, tasks: [parent.tasks[0]!] };
  stack = await startStack(
    scratch,
    [],
    {
      turns: [
        turns.plan(one),
        {
          when: { prompt_includes: 'Mode: task execution be\n' },
          report: {
            ...one,
            tasks: [
              {
                ...step('probe'),
                allowed_paths: [],
                acceptance: [{ id: 'AC1', text: 'Inspect the existing math signature.', verify: 'command' }],
              },
              { ...step('implement', ['probe']), allowed_paths: ['src/greet.js', 'tests/greet.test.js'] },
            ],
          },
        },
        execution(
          'probe',
          {},
          {
            report: report({
              files_changed: [],
              acceptance: [{ id: 'AC1', met: true, evidence: 'src/math.js exports add(a, b).' }],
            }),
          },
        ),
        execution('implement', greetFiles),
      ],
    },
    {
      checks: {
        test: `node -e "require('fs').appendFileSync(process.argv[1], 'run\\n'); require('fs').existsSync('tests/greet.test.js') ? require('child_process').execFileSync(process.execPath, ['--test', 'tests/greet.test.js'], {stdio:'inherit'}) : console.log('No test files found, exiting with code 0')" "${marker}"`,
      },
    },
  );
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval', 40_000);
  const detail = await stack.detail(issue.externalKey);
  const backend = detail.tasks.find((task) => task.key === 'be')!;
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{
      taskId: string;
      type: string;
      data: { checks?: Array<{ name: string; ok: boolean; required: boolean }> };
    }>;
  };
  const verified = response.taskTodos.filter(
    (event) => event.taskId === backend.id && event.type === 'task.todo.verified',
  );
  expect(verified).toHaveLength(2);
  expect(verified[0]!.data.checks?.find((check) => check.name === 'test')).toMatchObject({
    ok: false,
    required: false,
    detail: { skipped: true, scope: 'deferred' },
  });
  expect(verified[1]!.data.checks?.find((check) => check.name === 'test')).toMatchObject({
    ok: true,
    required: true,
  });
  // Backend final step, backend Check and integration reuse the same candidate evidence.
  expect(readFileSync(marker, 'utf8').trim().split('\n')).toHaveLength(1);
});

it('repairs failing execution evidence internally before advancing the TODO', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...parent, tasks: [step('parse')] },
      },
      execution('parse', {
        ...greetFiles,
        'src/greet.js': 'export const greet = (name) => `Bye, ${name}!`;\n',
      }),
      execution('parse', greetFiles),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  const detail = await stack.detail(issue.externalKey);
  const backend = detail.tasks.find((t) => t.key === 'be')!;
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ taskId: string; runId: string; type: string; data: { correcting?: boolean } }>;
  };
  const ledger = response.taskTodos.filter((e) => e.taskId === backend.id);
  expect(ledger.filter((e) => e.type === 'task.todo.started')).toHaveLength(1);
  const blocked = ledger.find((e) => e.type === 'task.todo.blocked')!;
  expect(blocked.data.correcting).toBe(true);
  expect(ledger.find((e) => e.type === 'task.todo.verified')?.runId).toBe(blocked.runId);
});

it('repairs a rejected evidence review internally and reruns independent verification', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...parent, tasks: [step('parse')] },
      },
      {
        when: { prompt_includes: 'Mode: task TODO verification' },
        report: {
          verdict: 'request_changes',
          summary: 'Add evidence for empty input.',
          findings: [
            {
              severity: 'major',
              file: 'tests/greet.test.js',
              line: null,
              title: 'Missing boundary proof',
              detail: 'Assert empty input.',
              criterion_id: 'AC1',
            },
          ],
        },
      },
      execution('parse', greetFiles),
      execution('parse', edgeTest),
      turns.task('qa', edgeTest),
      turns.review('rv'),
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'awaiting_approval');
  const detail = await stack.detail(issue.externalKey);
  expect(detail.runs.filter((r) => r.roleId === 'backend')).toHaveLength(1);
});

it('keeps a claimed-complete step blocked when independent verification rejects its evidence', async () => {
  stack = await startStack(scratch, [], {
    turns: [
      turns.plan(parent),
      {
        when: { prompt_includes: 'Mode: task execution be\n' },
        report: { ...parent, tasks: [step('parse'), step('edge', ['parse'])] },
      },
      {
        when: { prompt_includes: 'Mode: task TODO verification' },
        times: 100,
        report: {
          verdict: 'request_changes',
          summary: 'Missing required evidence.',
          findings: [
            {
              severity: 'major',
              file: 'src/greet.js',
              line: 1,
              title: 'Missing evidence',
              detail: 'Prove the required behavior.',
              criterion_id: 'AC1',
            },
          ],
        },
      },
      { ...execution('parse', greetFiles), times: 100 },
      execution('edge', edgeTest),
      stop,
    ],
  });
  const issue = await stack.openIssue();
  await stack.reach(issue.externalKey, 'escalated');
  const detail = await stack.detail(issue.externalKey);
  const response = (await stack.app.request('GET', `/api/work-items/${detail.item.id}`)).json as {
    taskTodos: Array<{ type: string; data: { key?: string } }>;
  };
  expect(response.taskTodos.filter((e) => e.type === 'task.todo.started').map((e) => e.data.key)).toEqual([
    'parse',
  ]);
  expect(response.taskTodos.some((e) => e.type === 'task.todo.verified')).toBe(false);
});
