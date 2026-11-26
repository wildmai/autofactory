import type { Decision, WorkReport } from '@factory/contracts';
import { describe, expect, it } from 'vitest';
import {
  type ActInput,
  applyRecovery,
  applySupervisorDecision,
  decideAct,
  decideHumanApproval,
  stopStandstill,
  waitsForPerson,
} from '../src/act';

const report = (over: Partial<WorkReport> = {}): WorkReport => ({
  status: 'done',
  summary: 's',
  files_changed: [],
  commands_run: [],
  acceptance: [{ id: 'AC1', met: true, evidence: 'e' }],
  open_questions: [],
  risks: [],
  follow_ups: [],
  wait: null,
  findings: [],
  ...over,
});
const base = (over: Partial<ActInput> = {}): ActInput => ({
  spentUsd: 1,
  budgetUsd: 15,
  dailyCapReached: false,
  run: { status: 'succeeded', error: null },
  report: report(),
  review: null,
  checks: [{ name: 'test', ok: true, required: true }],
  acceptance: [{ id: 'AC1', p: 0.95 }],
  thresholds: { auto: 0.8, supervisor: 0.5 },
  cycle: 1,
  ...over,
});
const failing = (over: Partial<ActInput> = {}) =>
  base({ checks: [{ name: 'test', ok: false, required: true }], ...over });
const rule = (i: ActInput) => {
  const o = decideAct(i);
  return o.kind === 'decision' ? `${o.ruleId}:${o.action}` : `need:${o.need}`;
};

describe('Act rules (section 6.3)', () => {
  const rows: Array<[string, ActInput, string]> = [
    ['cost reference spent still accepts', base({ spentUsd: 15 }), 'R5:accept'],
    ['daily reference never blocks', base({ dailyCapReached: true }), 'R5:accept'],
    ['R2 crash, first time', base({ run: { status: 'failed', error: 'boom' } }), 'R2:retry'],
    [
      'R2 crash, again: no retry limit (0063)',
      base({ run: { status: 'failed', error: 'boom' }, cycle: 7 }),
      'R2:retry',
    ],
    [
      'R2 recovers a crash even after a zero-cost round',
      base({ run: { status: 'failed', error: 'boom' }, freeRound: true }),
      'R2:retry',
    ],
    ['R2 timeout', base({ run: { status: 'timeout', error: null } }), 'R2:retry'],
    [
      'an unavailable model provider is an environment blocker before crash retry',
      base({ run: { status: 'failed', error: 'harness_api_unavailable: initial requests failed' } }),
      'ENV:escalate',
    ],
    [
      'a rejected task TODO goes to the supervisor',
      base({ run: { status: 'failed', error: 'task_todo_invalid: missing AC1' } }),
      'need:supervisor',
    ],
    [
      'a blocked task TODO goes to the supervisor',
      base({ run: { status: 'failed', error: 'task_todo_blocked: missing proof' } }),
      'need:supervisor',
    ],
    [
      'R2 still recovers a first process restart',
      base({ run: { status: 'failed', error: 'orchestrator_restart' } }),
      'R2:retry',
    ],
    [
      'R2 recovers an interrupted attempt without treating missing usage as a blocker',
      base({ run: { status: 'failed', error: 'orchestrator_restart' }, freeRound: true }),
      'R2:retry',
    ],
    [
      'NP0 asks a supervisor for a new approach after missing first output',
      base({ run: { status: 'failed', error: 'first_output_missing' } }),
      'NP:escalate',
    ],
    [
      'NP2 holds after the new approach also produced no output',
      base({
        run: { status: 'failed', error: 'first_output_missing' },
        noProgress: { repeated: true, what: 'no change' },
      }),
      'NP2:escalate',
    ],
    [
      'R2L usage limit, after an R2 retry',
      base({
        run: {
          status: 'failed',
          error: 'usage_limit: the limit is reached; it resets at 2026-10-26T05:40:00.000Z',
        },
        freeRound: true,
      }),
      'R2L:retry',
    ],
    ['R3 invalid output', base({ run: { status: 'invalid_output', error: null } }), 'R3:escalate'],
    [
      'a legacy internal run-budget error follows normal recovery',
      base({ run: { status: 'failed', error: 'run_budget_exceeded' } }),
      'R2:retry',
    ],
    [
      'R3 preserves the evidence after a free round too',
      base({ run: { status: 'invalid_output', error: null }, freeRound: true }),
      'R3:escalate',
    ],
    [
      'R4 blocked with questions',
      base({ report: report({ status: 'blocked', open_questions: ['which API?'] }) }),
      'R4:escalate',
    ],
    ['R5 accept', base(), 'R5:accept'],
    [
      'F1 routed findings reopen the owner (0028)',
      base({
        review: { verdict: 'request_changes', summary: 's', findings: [] },
        routedFindings: [{ owner: 'be', file: 'src/greet.js', title: 'Empty name crashes' }],
      }),
      'F1:recheck',
    ],
    [
      'F1 comes before R4',
      base({
        report: report({ status: 'blocked', open_questions: ['which API?'] }),
        routedFindings: [{ owner: 'be', file: 'src/a.js', title: 't' }],
      }),
      'F1:recheck',
    ],
    [
      'F1 comes after R2',
      base({
        run: { status: 'failed', error: 'boom' },
        routedFindings: [{ owner: 'be', file: 'src/a.js', title: 't' }],
      }),
      'R2:retry',
    ],
    [
      'F1 has no reopen limit (0063)',
      failing({ routedFindings: [{ owner: 'be', file: 'src/a.js', title: 't' }], cycle: 9 }),
      'F1:recheck',
    ],
    [
      'F2 a read-only task with an unplaced finding replans (0029)',
      base({
        review: {
          verdict: 'request_changes',
          summary: 's',
          findings: [
            { severity: 'major', file: 'docs/x.md', line: null, title: 't', detail: 'd', criterion_id: null },
          ],
        },
        readOnly: true,
      }),
      'F2:replan',
    ],
    [
      'F2 comes after F1',
      base({
        review: { verdict: 'request_changes', summary: 's', findings: [] },
        routedFindings: [{ owner: 'be', file: 'src/a.js', title: 't' }],
        readOnly: true,
      }),
      'F1:recheck',
    ],
    [
      'F2 not for a task that can change files: the failure class decides',
      base({
        review: { verdict: 'request_changes', summary: 's', findings: [] },
      }),
      'need:failure_class',
    ],
    ['F2 not when the read-only task found nothing', base({ readOnly: true }), 'R5:accept'],
    [
      'F2 not for low acceptance answers alone: an approving review goes to the supervisor (0039)',
      base({
        review: { verdict: 'approve', summary: 's', findings: [] },
        acceptance: [
          { id: 'AC1', p: 0.05 },
          { id: 'report_consistent', p: 0.48 },
        ],
        readOnly: true,
      }),
      'need:supervisor',
    ],
    [
      'R5 ignores a failed optional check',
      base({ checks: [{ name: 'custom:x', ok: false, required: false }] }),
      'R5:accept',
    ],
    [
      'no R5 with a blocker finding',
      base({
        review: {
          verdict: 'request_changes',
          summary: '',
          findings: [
            { severity: 'blocker', file: 'a', line: 1, title: 't', detail: 'd', criterion_id: null },
          ],
        },
      }),
      'need:failure_class',
    ],
    ['no R5 with a partial report', base({ report: report({ status: 'partial' }) }), 'need:failure_class'],
    [
      'no R6: a repeated failure class reworks again (0063)',
      failing({ cycle: 6, failureClass: { implementation_bug: 0.9 } }),
      'R9:rework',
    ],
    ['R7 needs the failure class', failing(), 'need:failure_class'],
    [
      'R7 unclear class',
      failing({ failureClass: { implementation_bug: 0.4, wrong_plan: 0.3 } }),
      'R7:escalate',
    ],
    ['R8 class in band', failing({ failureClass: { implementation_bug: 0.7 } }), 'need:supervisor'],
    [
      'R8 acceptance in band',
      base({ acceptance: [{ id: 'AC1', p: 0.6 }], failureClass: { implementation_bug: 0.9 } }),
      'need:supervisor',
    ],
    [
      'R8 when nothing failed but an acceptance answer is low (no failure class)',
      base({ acceptance: [{ id: 'AC1', p: 0.4 }] }),
      'need:supervisor',
    ],
    [
      'R8 when nothing failed and a review approves with minor findings',
      base({
        acceptance: [{ id: 'AC1', p: 0.6 }],
        review: {
          verdict: 'approve',
          summary: '',
          findings: [{ severity: 'minor', file: 'a', line: 1, title: 't', detail: 'd', criterion_id: null }],
        },
      }),
      'need:supervisor',
    ],
    ['R9 implementation bug', failing({ failureClass: { implementation_bug: 0.9 } }), 'R9:rework'],
    [
      'R9 has no cycle limit (0063)',
      failing({ cycle: 40, failureClass: { implementation_bug: 0.9 } }),
      'R9:rework',
    ],
    [
      'zero cost does not stop a meaningful rework',
      failing({ failureClass: { implementation_bug: 0.9 }, freeRound: true }),
      'R9:rework',
    ],
    ['zero cost does not stop acceptance', base({ freeRound: true }), 'R5:accept'],
    ['R10 wrong plan', failing({ failureClass: { wrong_plan: 0.85 } }), 'R10:replan'],
    ['R11 missing info', failing({ failureClass: { missing_info: 0.9 } }), 'R11:escalate'],
    ['R12 flaky environment', failing({ failureClass: { flaky_environment: 0.9 } }), 'R12:retry'],
    [
      'R12 again: no retry limit (0063)',
      failing({ failureClass: { flaky_environment: 0.9 }, cycle: 4 }),
      'R12:retry',
    ],
    ['R13 out of scope', failing({ failureClass: { out_of_scope: 0.9 } }), 'R13:escalate'],
  ];
  it.each(rows)('%s', (_n, input, expected) => {
    expect(rule(input)).toBe(expected);
  });

  it('R8 applies the supervisor action but never accepts with a failed check', () => {
    const decision = {
      action: 'accept' as const,
      reason: 'looks fine',
      rework_instructions: null,
      question_for_human: null,
      investigate: null,
    };
    expect(rule(failing({ failureClass: { implementation_bug: 0.7 }, supervisorDecision: decision }))).toBe(
      'R8:rework',
    );
    // No cycle limit (0063): a late cycle reworks too.
    expect(
      rule(failing({ cycle: 30, failureClass: { implementation_bug: 0.7 }, supervisorDecision: decision })),
    ).toBe('R8:rework');
    const ok = base({
      acceptance: [{ id: 'AC1', p: 0.6 }],
      failureClass: { implementation_bug: 0.9 },
      supervisorDecision: decision,
    });
    const o = decideAct(ok);
    expect(o).toMatchObject({ kind: 'decision', action: 'accept', ruleId: 'R8', decidedBy: 'supervisor' });
  });

  it('applies the supervisor decision when nothing failed', () => {
    const decide = (action: 'accept' | 'rework' | 'escalate') => ({
      action,
      reason: 'r',
      rework_instructions: null,
      question_for_human: action === 'escalate' ? 'q?' : null,
      investigate: null,
    });
    const low = (action: 'accept' | 'rework' | 'escalate') =>
      decideAct(base({ acceptance: [{ id: 'AC1', p: 0.4 }], supervisorDecision: decide(action) }));
    expect(low('accept')).toMatchObject({ action: 'accept', ruleId: 'R8', decidedBy: 'supervisor' });
    expect(low('rework')).toMatchObject({ action: 'rework', ruleId: 'R8' });
    expect(low('escalate')).toMatchObject({ action: 'escalate', ruleId: 'R8', questions: ['q?'] });
  });

  it('R4 passes the questions through', () => {
    expect(decideAct(base({ report: report({ status: 'blocked', open_questions: ['q1'] }) }))).toMatchObject({
      questions: ['q1'],
    });
  });
});

describe('human approval of an escalated task (docs/decisions/0021)', () => {
  it('accepts as a human decision, whatever the report and acceptance answers say', () => {
    expect(
      decideHumanApproval(
        base({
          report: report({ status: 'blocked', open_questions: ['q'] }),
          acceptance: [{ id: 'AC1', p: 0.1 }],
        }),
      ),
    ).toMatchObject({ kind: 'decision', action: 'accept', ruleId: 'human_approve', decidedBy: 'human' });
  });

  it('does not accept a failed required check or a failed run', () => {
    expect(decideHumanApproval(failing())).toMatchObject({ action: 'escalate', ruleId: 'human_approve' });
    expect(decideHumanApproval(base({ run: { status: 'failed', error: 'boom' } }))).toMatchObject({
      action: 'escalate',
      reason: expect.stringContaining('boom'),
    });
    expect(
      decideHumanApproval(base({ checks: [{ name: 'lint', ok: false, required: false }] })),
    ).toMatchObject({ action: 'accept' });
  });
});

describe('recovering from an escalation (docs/decisions/0022)', () => {
  const dec = (over: Partial<Decision> = {}): Decision => ({
    action: 'rework',
    reason: 'r',
    rework_instructions: null,
    question_for_human: null,
    investigate: null,
    ...over,
  });
  const escalation = (ruleId: string, questions: string[] = []) => {
    const o = decideAct(base({ report: report({ status: 'blocked', open_questions: ['q'] }) }));
    if (o.kind !== 'decision') throw new Error('expected a decision');
    return { ...o, ruleId, questions };
  };

  it('only the budget, a free round and a supervisor question for the author wait for a person', () => {
    expect(waitsForPerson(escalation('R1'))).toBe(false);
    expect(waitsForPerson(escalation('R15'))).toBe(false);
    expect(waitsForPerson(escalation('R2I'))).toBe(false);
    expect(waitsForPerson(escalation('R8', ['Which locale?']))).toBe(true);
    expect(waitsForPerson(escalation('R8'))).toBe(false);
    expect(waitsForPerson(escalation('R4', ['q']))).toBe(false);
    expect(waitsForPerson(escalation('R11', ['q']))).toBe(false);
    for (const r of ['ENV', 'R3']) expect(waitsForPerson(escalation(r))).toBe(true);
    for (const r of ['R2', 'R7', 'R13']) expect(waitsForPerson(escalation(r))).toBe(false);
  });

  it('applies the recovery as R14, with rework instructions in the reason the agent reads', () => {
    const o = applyRecovery(dec({ rework_instructions: 'Trim the name.' }), base(), escalation('R4', ['q']));
    expect(o).toMatchObject({ action: 'rework', ruleId: 'R14', decidedBy: 'supervisor' });
    expect(o.reason).toContain('Recovered from an escalation (');
    expect(o.reason).toContain('Instructions: Trim the name.');
    expect(
      applyRecovery(dec({ action: 'replan', reason: 'Give T6 the evidence.' }), base(), escalation('R13')),
    ).toMatchObject({
      action: 'replan',
      reason: expect.stringContaining('Give T6 the evidence.'),
    });
  });

  it('accepts only a succeeded run with required checks ok', () => {
    expect(applyRecovery(dec({ action: 'accept' }), base(), escalation('R13')).action).toBe('accept');
    expect(applyRecovery(dec({ action: 'accept' }), failing(), escalation('R13')).action).toBe('rework');
  });

  it('escalates with the question for the author, or says it gave up', () => {
    expect(
      applyRecovery(
        dec({ action: 'escalate', question_for_human: 'Which locale?', investigate: null }),
        base(),
        escalation('R4'),
      ),
    ).toMatchObject({ action: 'escalate', questions: ['Which locale?'] });
    expect(applyRecovery(dec({ action: 'escalate' }), base(), escalation('R13')).reason).toContain('gave up');
  });

  it('R8 rework carries the supervisor instructions in its reason', () => {
    const o = applySupervisorDecision(dec({ rework_instructions: 'Add a test.' }), true);
    expect(o).toMatchObject({ action: 'rework', reason: 'r Instructions: Add a test.' });
  });
});

describe('historical role references do not decide execution (0108)', () => {
  const quota = (spentUsd: number, capUsd: number | null = 20) => ({ role: 'backend', spentUsd, capUsd });

  it('continues rework above the historical role reference', () => {
    const o = decideAct(failing({ failureClass: { implementation_bug: 0.9 }, quota: quota(20.5) }));
    expect(o).toMatchObject({ kind: 'decision', action: 'rework', ruleId: 'R9' });
    expect(o.kind === 'decision' && waitsForPerson(o)).toBe(false);
  });

  it('still accepts work that passes, and lets rounds go on under the quota or when it is unlimited', () => {
    expect(rule(base({ quota: quota(25) }))).toBe('R5:accept');
    expect(rule(failing({ failureClass: { implementation_bug: 0.9 }, quota: quota(19) }))).toBe('R9:rework');
    expect(rule(failing({ failureClass: { implementation_bug: 0.9 }, quota: quota(500, null) }))).toBe(
      'R9:rework',
    );
  });

  it('recovers a run stopped by a retired quota', () => {
    expect(rule(base({ run: { status: 'failed', error: 'role_budget_exceeded' }, quota: quota(20) }))).toBe(
      'R2:retry',
    );
  });
});

describe('zero-cost observations (0108)', () => {
  it('uses actual implementation evidence instead of missing price information', () => {
    const o = decideAct(failing({ failureClass: { implementation_bug: 0.9 }, freeRound: true }));
    expect(o).toMatchObject({ kind: 'decision', action: 'rework', ruleId: 'R9' });
    expect(o.kind === 'decision' && o.reason).not.toMatch(/spent nothing/);
    expect(o.kind === 'decision' && o.reason).not.toMatch(/pricing\.codex/);
  });

  it('leaves escalations and accepts alone', () => {
    expect(
      rule(base({ freeRound: true, report: report({ status: 'blocked', open_questions: ['q'] }) })),
    ).toBe('R4:escalate');
    expect(rule(failing({ freeRound: true, failureClass: { out_of_scope: 0.9 } }))).toBe('R13:escalate');
  });
});

describe('F1 (docs/decisions/0028)', () => {
  it('names every owner once and the problems in the reason', () => {
    const o = decideAct(
      base({
        routedFindings: [
          { owner: 'be', file: 'src/a.js', title: 'A' },
          { owner: 'be', file: 'src/b.js', title: 'B' },
          { owner: 'fe', file: 'web/x.html', title: 'X' },
        ],
      }),
    );
    expect(o).toMatchObject({ kind: 'decision', action: 'recheck', ruleId: 'F1', owners: ['be', 'fe'] });
    expect(o.kind === 'decision' && o.reason).toBe(
      'Found 3 problem(s) in the work of be, fe: A (be: src/a.js); B (be: src/b.js); X (fe: web/x.html). Reopening be, fe, then checking again.',
    );
  });
});

describe('P1 (docs/decisions/0049)', () => {
  const outside = (over: Partial<ActInput> = {}) =>
    base({
      checks: [
        { name: 'forbidden_paths', ok: false, required: true },
        { name: 'test', ok: true, required: true },
      ],
      outsidePlan: ['tests/public-repo-links.test.mjs'],
      ...over,
    });

  it('replans when the done work only went outside the plan, to files policy allows', () => {
    const o = decideAct(outside());
    expect(o).toMatchObject({ kind: 'decision', action: 'replan', ruleId: 'P1' });
    expect(o.kind === 'decision' && o.reason).toMatch(/tests\/public-repo-links\.test\.mjs/);
    expect(o.kind === 'decision' && o.paths).toEqual(['tests/public-repo-links.test.mjs']);
    expect(o.kind === 'decision' && o.reason).toMatch(/belong in the same task/);
  });

  it('does not apply when another required check failed, a file is forbidden by policy, or the work is not done', () => {
    expect(
      rule(
        outside({
          checks: [
            { name: 'forbidden_paths', ok: false, required: true },
            { name: 'test', ok: false, required: true },
          ],
        }),
      ),
    ).not.toBe('P1:replan');
    expect(rule(outside({ outsidePlan: [] }))).not.toBe('P1:replan');
    expect(rule(outside({ report: report({ status: 'blocked' }) }))).not.toBe('P1:replan');
  });

  it('keeps path replanning independent of cost observations', () => {
    expect(rule(outside({ cycle: 12 }))).toBe('P1:replan');
    expect(rule(outside({ freeRound: true }))).toBe('P1:replan');
  });
});

describe('NP and ENV (docs/decisions/0066)', () => {
  const still = { repeated: false, what: 'the rework round ended with the same files as before it' };

  it('NP: a rule that would start the same round again sends it to the supervisor for a different way', () => {
    const o = decideAct(failing({ noProgress: still, failureClass: { implementation_bug: 0.95 } }));
    expect(o).toMatchObject({ kind: 'decision', action: 'escalate', ruleId: 'NP' });
    if (o.kind !== 'decision') throw new Error('expected a decision');
    expect(o.reason).toMatch(/No progress: the rework round ended with the same files/);
    expect(waitsForPerson(o)).toBe(false);
    // The failure class is asked first: Jev decides, NP only stops an identical round.
    expect(rule(failing({ noProgress: still }))).toBe('need:failure_class');
  });

  it('retains provider refusal and invalid-report blockers independently of cost', () => {
    expect(
      rule(
        base({
          run: { status: 'failed', error: 'provider_budget_exceeded' },
          budgetUsd: 0,
          spentUsd: 100,
          freeRound: true,
        }),
      ),
    ).toBe('ENV:escalate');
    expect(rule(base({ run: { status: 'invalid_output', error: 'schema' }, budgetUsd: 0 }))).toBe(
      'R3:escalate',
    );
  });

  it('routes repeated identical owner findings to a different approach even at zero price', () => {
    expect(
      rule(
        base({
          routedFindings: [{ owner: 'be', file: 'src/greet.js', title: 'same defect' }],
          freeRound: true,
          noProgress: still,
        }),
      ),
    ).toBe('NP:escalate');
  });

  it("NP leaves Jev's and the supervisor's other ways alone, and work that passes", () => {
    expect(rule(failing({ noProgress: still, failureClass: { wrong_plan: 0.95 } }))).toBe('R10:replan');
    expect(rule(base({ noProgress: still }))).toBe('R5:accept');
    const sup: Decision = {
      action: 'rework',
      reason: 'r',
      rework_instructions: 'x',
      question_for_human: null,
      investigate: null,
    };
    expect(
      rule(base({ acceptance: [{ id: 'AC1', p: 0.6 }], noProgress: still, supervisorDecision: sup })),
    ).toBe('R8:rework');
  });

  it('NP2: the way out did not move either, so a person decides', () => {
    const o = decideAct(
      failing({ noProgress: { ...still, repeated: true }, failureClass: { implementation_bug: 0.95 } }),
    );
    expect(o).toMatchObject({ action: 'escalate', ruleId: 'NP2' });
    if (o.kind !== 'decision') throw new Error('expected a decision');
    expect(o.reason).toMatch(/`\/factory replan <note>`/);
    expect(waitsForPerson(o)).toBe(true);
  });

  it('also stops repeated ineffective supervisor recovery from a blocked report', () => {
    const input = base({ report: report({ status: 'blocked', open_questions: ['Trim?'] }), budgetUsd: 0 });
    const escalation = decideAct(input);
    if (escalation.kind !== 'decision') throw new Error('expected a decision');
    const recovered = applyRecovery(
      {
        action: 'rework',
        reason: 'Try again.',
        rework_instructions: 'Same approach.',
        question_for_human: null,
        investigate: null,
      },
      input,
      escalation,
    );
    expect(stopStandstill(recovered, { ...still, repeated: true })).toMatchObject({
      action: 'escalate',
      ruleId: 'NP2',
    });
  });

  it('ENV: a required check that cannot run on the host waits for a person, whatever else failed', () => {
    for (const exitCode of [127, 126]) {
      const o = decideAct(
        base({
          checks: [
            { name: 'lint', ok: false, required: true, exitCode },
            { name: 'test', ok: false, required: true, exitCode: 1 },
          ],
        }),
      );
      expect(o).toMatchObject({ action: 'escalate', ruleId: 'ENV' });
      if (o.kind !== 'decision') throw new Error('expected a decision');
      expect(o.reason).toMatch(new RegExp(`lint \\(exit ${exitCode}\\)`));
      expect(waitsForPerson(o)).toBe(true);
    }
    // An optional check, or an ordinary failure, is not the host's problem.
    expect(rule(base({ checks: [{ name: 'opt', ok: false, required: false, exitCode: 127 }] }))).toBe(
      'R5:accept',
    );
    expect(rule(failing({ checks: [{ name: 'test', ok: false, required: true, exitCode: 1 }] }))).toBe(
      'need:failure_class',
    );
  });
});

describe('R5C: the checker verifies, the supervisor is not asked first (docs/decisions/0078)', () => {
  const inBand = base({
    acceptance: [
      { id: 'AC1', p: 0.6 },
      { id: 'report_consistent', p: 0.9 },
    ],
  });
  it('accepts work with nothing failed, every criterion claimed and every answer in the band', () => {
    expect(rule({ ...inBand, checkerVerifies: true })).toBe('R5C:accept');
  });
  it('asks the supervisor without the checker, below the band, or with a criterion not claimed', () => {
    expect(rule(inBand)).toBe('need:supervisor');
    expect(rule({ ...inBand, checkerVerifies: true, acceptance: [{ id: 'AC1', p: 0.4 }] })).toBe(
      'need:supervisor',
    );
    const unclaimed = report({ acceptance: [{ id: 'AC1', met: true, evidence: ' ' }] });
    expect(rule({ ...inBand, checkerVerifies: true, report: unclaimed })).toBe('need:supervisor');
  });
  it('never accepts a failed check or a report that is not done', () => {
    expect(
      rule({ ...inBand, checkerVerifies: true, checks: [{ name: 'test', ok: false, required: true }] }),
    ).not.toBe('R5C:accept');
    expect(rule({ ...inBand, checkerVerifies: true, report: report({ status: 'partial' }) })).not.toBe(
      'R5C:accept',
    );
  });
});
