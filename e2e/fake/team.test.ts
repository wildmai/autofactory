// Docs/decisions/0066, fake mode: small issues get a small plan, agents build on each other's verified results, a
// round that changes nothing goes to the supervisor and then a person, a check the host cannot run goes to a person,
// work the retired change-size limit escalated is decided again, and the console reads the PDCA timing.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { events, and, checks, decisions, eq, inArray, workItems } from '@factory/db';
import { choice } from '@factory/fake-jev';
import { releaseRetiredEscalations, waitFor } from '@factory/orchestrator/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadProject } from '../../apps/orchestrator/src/context';
import { investigate } from '../../apps/orchestrator/src/investigate';
import { greetFiles, report } from './helpers';
import { KINDS, type Stack, brokenGreet, edgeTest, featurePlan, plan, startStack, turns } from './pdca';

const scratch = mkdtempSync(join(tmpdir(), 'e2e-team-'));
let stack: Stack | null = null;
afterEach(async () => {
  await stack?.stop();
  stack = null;
});

const sized = (size: string) => ({
  checkpoint: 'intake.triage',
  answers: {
    kind: choice(KINDS, 'bug', 0.95),
    high_risk: { noul: 0.05 },
    size: choice(['XS', 'S', 'M', 'L', 'XL'], size, 0.9),
  },
});

type Timing = {
  totalMs: number;
  open: boolean;
  byPhase: Record<'Plan' | 'Do' | 'Check' | 'Act' | 'Wait', number>;
  tasks: Array<{ key: string; cycles: Array<{ cycle: number; attempts: Array<{ status: string }> }> }>;
  itemRuns: Array<{ role: string; label: string | null; status: string }>;
  agentMs: number;
};

describe('a team toward one objective (0066)', () => {
  it('asks for evidence and changes approach when a worker spends its first-output window reading', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task(
            'be',
            {},
            {},
            {
              events: [{ type: 'tool', name: 'Bash', input: { command: 'git status --short' } }],
              sleep_ms: 8000,
            },
          ),
          {
            when: { resume: true, prompt_includes: 'Stop working now' },
            report: report({
              status: 'partial',
              summary: 'No implementation exists. The first change is the greet function and its test.',
              files_changed: [],
              acceptance: [{ id: 'AC1', met: false, evidence: 'No changed files.' }],
              findings: [
                {
                  severity: 'minor',
                  file: 'README.md',
                  line: null,
                  title: 'Clarify future path ownership',
                  detail:
                    'This wording can be clarified independently and does not block the current implementation.',
                  criterion_id: null,
                },
              ],
            }),
          },
          {
            when: { prompt_includes: 'Mode: recover' },
            report: {
              action: 'rework',
              reason: 'Establish the smallest feature first.',
              rework_instructions: 'Write greet() and its test before investigating anything else.',
              question_for_human: null,
              investigate: null,
            },
          },
          turns.task('be', greetFiles, {}, { sleep_ms: 2700 }),
          turns.task('qa', edgeTest),
          turns.review('rv'),
        ],
      },
      { checks: {} },
    );
    const s = stack;
    const adapter = s.app.ctx.harnesses.claude_code;
    const run = adapter.run.bind(adapter);
    vi.spyOn(adapter, 'run').mockImplementation((req, onEvent, signal) => {
      if (req.role.id === 'supervisor' && req.prompt.includes('Mode: recover')) {
        expect(req.prompt).toContain('Execution TODO from Factory event ledger');
        expect(req.prompt).toContain('"current":{"key":"step1"');
      }
      const proof = req.firstOutput;
      return run(proof ? { ...req, firstOutput: { ...proof, afterMs: 1800 } } : req, onEvent, signal);
    });
    const issue = await s.openIssue();
    await s.reach(issue.externalKey, 'awaiting_approval');
    const d = await s.detail(issue.externalKey);
    const backend = d.tasks.find((task) => task.key === 'be')!;
    expect(backend).toMatchObject({ state: 'accepted', cycle: 2 });
    const observed = await s.app.ctx.db.select().from(events).where(eq(events.workItemId, d.item.id));
    expect(
      observed
        .filter((event) => event.taskId === backend.id && event.type === 'run.finished')
        .map((event) => event.data),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          error: 'first_output_missing',
          wrap_up: expect.stringContaining('first output'),
        }),
      ]),
    );
    expect(
      d.decisions
        .filter((decision) => decision.taskId === backend.id)
        .map((decision) => [decision.ruleId, decision.action]),
    ).toEqual([
      ['R14', 'rework'],
      ['R5', 'accept'],
    ]);
  });

  it('plans a small issue as one task, and the checker builds on the checks that already passed', async () => {
    const one = plan([
      {
        key: 'fix',
        role: 'backend',
        title: 'Fix greet() and test it',
        depends_on: [],
        allowed_paths: ['src/**', 'tests/**'],
      },
    ]);
    stack = await startStack(
      scratch,
      [sized('S')],
      {
        turns: [
          // Only a plan briefing that names the small-issue path gets this one-task plan.
          { when: { prompt_includes: '## Small issue (size S)' }, report: one },
          turns.task('fix', greetFiles),
          // Only a checker briefing that says the full checks already passed on its commit gets an answer.
          {
            when: { prompt_includes: 'already ran the full checks on this merged commit' },
            report: report({
              summary: 'greet() works end to end',
              files_changed: [],
              acceptance: [{ id: 'ISSUE', met: true, evidence: 'node -e greet(Ava) printed Hello, Ava!' }],
            }),
          },
        ],
      },
      { policies: { checker: true } },
    );
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const d = await stack.detail(issue.externalKey);
    expect(d.tasks.map((t) => [t.key, t.state])).toEqual([['fix', 'accepted']]);

    // The timing of every PDCA phase, the task's attempts and the item's own runs.
    const timing = (await stack.app.request('GET', `/api/work-items/${d.item.id}/timing`)).json as Timing;
    expect(timing.open).toBe(true);
    expect(timing.byPhase.Plan).toBeGreaterThan(0);
    expect(timing.byPhase.Do).toBeGreaterThan(0);
    expect(timing.byPhase.Check).toBeGreaterThan(0);
    expect(timing.tasks).toMatchObject([
      { key: 'fix', cycles: [{ cycle: 1, attempts: [{ status: 'succeeded' }] }] },
    ]);
    expect(timing.itemRuns.map((r) => [r.role, r.label])).toEqual(
      expect.arrayContaining([
        ['supervisor', 'plan'],
        ['checker', null],
      ]),
    );
    expect(timing.totalMs).toBeGreaterThanOrEqual(timing.byPhase.Do);
  });

  it('rounds that change files without fixing the failed criterion go to the supervisor once, then to a person', async () => {
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        ...[1, 2, 3].map((cycle) =>
          turns.task('be', {
            ...brokenGreet,
            'src/greet.js': `${brokenGreet['src/greet.js']}// attempt ${cycle}\n`,
          }),
        ),
        {
          when: { prompt_includes: 'Mode: recover' },
          report: {
            action: 'rework',
            reason: 'Try a different fix.',
            rework_instructions: 'Return "Hello, <name>!" exactly.',
            question_for_human: null,
            investigate: null,
          },
        },
      ],
    });
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'escalated');
    const d = await stack.detail(issue.externalKey);
    const be = d.tasks.find((t) => t.key === 'be')!;
    const mine = d.decisions.filter((x) => x.taskId === be.id).map((x) => [x.ruleId, x.action]);
    // R9 rework; the same result again: NP goes to the supervisor, which reworks (R14); the same once more: NP2.
    expect(mine).toEqual([
      ['R9', 'rework'],
      ['R14', 'rework'],
      ['NP2', 'escalate'],
    ]);
    expect(d.decisions.find((x) => x.ruleId === 'R14')!.reason).toMatch(
      /No progress: the rework round ended/,
    );
    expect(d.decisions.find((x) => x.ruleId === 'NP2')!.reason).toMatch(/A person decides/);
    expect(be).toMatchObject({ state: 'escalated', cycle: 3 });
  });

  it('the supervisor has an agent run the command it needs, then decides with the answer (0067)', async () => {
    const decision = (over: Record<string, unknown>) => ({
      action: 'rework',
      reason: 'r',
      rework_instructions: null,
      question_for_human: null,
      investigate: null,
      ...over,
    });
    stack = await startStack(scratch, [], {
      turns: [
        turns.plan(featurePlan()),
        turns.task('be', greetFiles, {
          status: 'blocked',
          open_questions: ['Does the old test still pass?'],
          acceptance: [
            {
              id: 'AC1',
              met: false,
              evidence: 'The required behavior has not yet been confirmed against the old suite.',
            },
          ],
        }),
        // The second recover briefing carries the agent's answer.
        {
          when: { prompt_includes: '## Investigations you asked for' },
          report: decision({
            reason: 'The tester ran the suite: it passes.',
            rework_instructions: 'It passes; finish the task.',
          }),
        },
        {
          when: { prompt_includes: 'Mode: recover' },
          sleep_ms: 3000,
          report: decision({
            action: 'investigate',
            reason: 'Need the test result.',
            investigate: { role: null, request: 'Run node --test tests/*.test.js and report what fails.' },
          }),
        },
        {
          when: { prompt_includes: '# Investigation for' },
          report: report({
            summary: 'All 1 test passes.',
            files_changed: [],
            acceptance: [],
            commands_run: [{ cmd: 'node --test tests/*.test.js', exit_code: 0 }],
          }),
        },
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await stack.openIssue();
    const s = stack;
    const backend = await waitFor(
      async () => {
        const detail = await s.detail(issue.externalKey);
        const deciding = detail.tasks.find((t) => t.key === 'be' && t.state === 'deciding');
        return deciding && detail.runs.some((r) => r.kind === 'supervisor' && r.status === 'running')
          ? deciding
          : false;
      },
      { what: 'first paid decision is running' },
    );
    await s.app.ctx.queue.send(
      'act',
      { taskId: backend.id, cycle: backend.cycle },
      { singletonKey: 'duplicate-act-claim' },
    );
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const d = await stack.detail(issue.externalKey);
    const be = d.tasks.find((t) => t.key === 'be')!;
    expect(d.decisions.filter((x) => x.taskId === be.id).map((x) => [x.ruleId, x.action])).toEqual([
      ['R14', 'rework'],
      ['R5', 'accept'],
    ]);
    expect(d.decisions[0]!.reason).toMatch(/The tester ran the suite: it passes/);
    // The command ran in a tester's run of its own, not in the supervisor's.
    const investigation = d.runs.find(
      (r) =>
        r.kind === 'worker' && r.roleId === 'tester' && (r as { taskId?: string | null }).taskId === null,
    );
    expect(investigation).toBeDefined();
    const runEvents = await s.app.ctx.db.select().from(events).where(eq(events.workItemId, d.item.id));
    expect(
      runEvents.filter(
        (event) => event.type === 'run.started' && (event.data as { label?: string }).label === 'decide',
      ),
    ).toHaveLength(2);
    expect(
      d.runs.filter(
        (r) =>
          r.kind === 'worker' && r.roleId === 'tester' && (r as { taskId?: string | null }).taskId === null,
      ),
    ).toHaveLength(1);
    const probe = runEvents.find(
      (event) => event.runId === investigation!.id && event.type === 'run.started',
    )!.data as { request: string; commit: string };
    const [item] = await s.app.ctx.db.select().from(workItems).where(eq(workItems.id, d.item.id));
    const { project } = await loadProject(s.app.ctx.db, s.projectId);
    const replay = await investigate(s.app.ctx, {
      project,
      item: item!,
      role: null,
      request: probe.request,
      ref: probe.commit,
      purpose: 'Resume the same decision',
      decisionKey: `${backend.id}:${backend.cycle}`,
    });
    expect(replay).toMatchObject({ status: 'succeeded', runId: investigation!.id, costUsd: 0 });
    const supervisorArgv = d.runs
      .filter((r) => r.kind === 'supervisor')
      .flatMap((r) => r.argv)
      .join(' ');
    expect(supervisorArgv).toMatch(/--disallowedTools [^ ]*Bash/);
  });

  it('the supervisor can have an agent find a fact before it plans (0067)', async () => {
    const ask = {
      summary: '',
      assumptions: [],
      risks: [],
      needs_human_approval: false,
      no_change: null,
      tasks: [],
      investigate: { role: 'backend', request: 'Does greet() exist on the default branch? Show the file.' },
    };
    stack = await startStack(scratch, [], {
      turns: [
        { when: { prompt_includes: '## Investigations you asked for' }, report: featurePlan() },
        { when: { prompt_includes: 'Mode: plan' }, report: ask },
        {
          when: { prompt_includes: 'Does greet() exist on the default branch?' },
          report: report({ summary: 'No: src/greet.js does not exist.', files_changed: [], acceptance: [] }),
        },
        turns.task('be', greetFiles),
        turns.task('qa', edgeTest),
        turns.review('rv'),
      ],
    });
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'awaiting_approval');
    const d = await stack.detail(issue.externalKey);
    expect(d.plan?.version).toBe(1);
    expect(d.runs.filter((r) => r.kind === 'supervisor')).toHaveLength(2);
    expect(
      d.runs.some(
        (r) =>
          r.kind === 'worker' && r.roleId === 'backend' && (r as { taskId?: string | null }).taskId === null,
      ),
    ).toBe(true);
  });

  it('a check the host cannot run waits for a person instead of reworking the task', async () => {
    stack = await startStack(
      scratch,
      [],
      { turns: [turns.plan(featurePlan()), turns.task('be', greetFiles)] },
      { checks: { test: 'node --test tests/*.test.js', lint: 'no-such-linter --check .' } },
    );
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'escalated');
    const d = await stack.detail(issue.externalKey);
    expect(d.decisions.map((x) => [x.ruleId, x.action])).toEqual([['ENV', 'escalate']]);
    expect(d.decisions[0]!.reason).toMatch(/lint \(exit 127\) could not run on this host/);
    // No supervisor recovery run: the host is a person's to fix.
    expect(d.runs.filter((r) => r.kind === 'supervisor')).toHaveLength(1);
  });

  it('decides again on work the retired change-size limit escalated, without running it again', async () => {
    stack = await startStack(
      scratch,
      [],
      {
        turns: [
          turns.plan(featurePlan()),
          turns.task('be', greetFiles),
          turns.task('qa', edgeTest),
          turns.review('rv'),
        ],
      },
      { checks: { test: 'node --test tests/*.test.js', lint: 'no-such-linter --check .' } },
    );
    const issue = await stack.openIssue();
    await stack.reach(issue.externalKey, 'escalated');
    let d = await stack.detail(issue.externalKey);
    const be = d.tasks.find((t) => t.key === 'be')!;
    const workerRuns = d.runs.filter((r) => r.kind === 'worker').length;
    // Make it look like an escalation by the old diff_size check: its row as migration 0008 leaves it.
    const db = stack.app.ctx.db;
    // This fixture represents a task accepted before execution TODOs existed.
    await db
      .delete(events)
      .where(
        and(
          eq(events.taskId, be.id),
          inArray(events.type, [
            'task.todo.planned',
            'task.todo.started',
            'task.todo.invocation',
            'task.todo.verified',
            'task.todo.blocked',
            'task.todo.rejected',
          ]),
        ),
      );
    await db.delete(checks).where(and(eq(checks.taskId, be.id), eq(checks.name, 'task_todos')));
    await db
      .update(checks)
      .set({
        name: 'diff_size',
        detail: { required: false, retired: true },
        summary: '900 changed lines (max 800)',
      })
      .where(eq(checks.name, 'lint'));
    await db
      .update(decisions)
      .set({ ruleId: 'R13', reason: 'Nothing else applies' })
      .where(eq(decisions.taskId, be.id));
    // The project no longer runs the missing linter either.
    await stack.app.request('PUT', `/api/projects/${stack.projectId}/settings`, {
      ...((await stack.app.request('GET', `/api/projects/${stack.projectId}/settings`)).json as object),
      checks: { test: 'node --test tests/*.test.js' },
    });

    expect(await releaseRetiredEscalations(stack.app.ctx)).toEqual([d.item.id]);
    await stack.reach(issue.externalKey, 'awaiting_approval');
    d = await stack.detail(issue.externalKey);
    expect(d.tasks.find((t) => t.key === 'be')).toMatchObject({ state: 'accepted', cycle: 1 });
    expect(d.decisions.filter((x) => x.taskId === be.id).map((x) => x.ruleId)).toEqual(['R13', 'R5']);
    // be's work was decided on its existing run; only qa and rv ran.
    expect(d.runs.filter((r) => r.kind === 'worker').length).toBe(workerRuns + 1);
    // Released once: nothing is escalated any more.
    expect(await releaseRetiredEscalations(stack.app.ctx)).toEqual([]);
  });
});
