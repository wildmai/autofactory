import type { WorkReport } from '@factory/contracts';
import { describe, expect, it } from 'vitest';
import { type ActInput, decideAct, decideHumanApproval } from '../src/act';

const report = (over: Partial<WorkReport> = {}): WorkReport => ({
  status: 'done',
  summary: 's',
  files_changed: [],
  commands_run: [],
  acceptance: [{ id: 'AC1', met: true, evidence: 'e' }],
  open_questions: [],
  risks: [],
  follow_ups: [],
  ...over,
});
const base = (over: Partial<ActInput> = {}): ActInput => ({
  spentUsd: 1,
  budgetUsd: 15,
  dailyCapReached: false,
  run: { status: 'succeeded', error: null },
  rulesThisCycle: [],
  report: report(),
  review: null,
  checks: [{ name: 'test', ok: true, required: true }],
  acceptance: [{ id: 'AC1', p: 0.95 }],
  thresholds: { auto: 0.8, supervisor: 0.5 },
  cycle: 1,
  maxCycles: 3,
  sameFailureStreak: 0,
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
    ['R1 budget spent', base({ spentUsd: 15 }), 'R1:escalate'],
    ['R1 daily cap', base({ dailyCapReached: true }), 'R1:escalate'],
    ['R2 crash, first time', base({ run: { status: 'failed', error: 'boom' } }), 'R2:retry'],
    [
      'R2 crash, again in the cycle',
      base({ run: { status: 'failed', error: 'boom' }, rulesThisCycle: ['R2'] }),
      'R2:escalate',
    ],
    ['R2 timeout', base({ run: { status: 'timeout', error: null } }), 'R2:retry'],
    [
      'R2L usage limit, after an R2 retry',
      base({
        run: {
          status: 'failed',
          error: 'usage_limit: the limit is reached; it resets at 2026-10-26T05:40:00.000Z',
        },
        rulesThisCycle: ['R2', 'R2L'],
      }),
      'R2L:retry',
    ],
    ['R3 invalid output', base({ run: { status: 'invalid_output', error: null } }), 'R3:retry'],
    [
      'R3 invalid output again',
      base({ run: { status: 'invalid_output', error: null }, rulesThisCycle: ['R3'] }),
      'R3:escalate',
    ],
    [
      'R4 blocked with questions',
      base({ report: report({ status: 'blocked', open_questions: ['which API?'] }) }),
      'R4:escalate',
    ],
    ['R5 accept', base(), 'R5:accept'],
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
    ['R6 repeated failure', failing({ sameFailureStreak: 2 }), 'R6:escalate'],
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
      'R9 does not apply at max cycles → R13',
      failing({ cycle: 3, failureClass: { implementation_bug: 0.9 } }),
      'R13:escalate',
    ],
    ['R10 wrong plan', failing({ failureClass: { wrong_plan: 0.85 } }), 'R10:replan'],
    ['R11 missing info', failing({ failureClass: { missing_info: 0.9 } }), 'R11:escalate'],
    ['R12 flaky environment', failing({ failureClass: { flaky_environment: 0.9 } }), 'R12:retry'],
    [
      'R12 only once per cycle → R13',
      failing({ failureClass: { flaky_environment: 0.9 }, rulesThisCycle: ['R12'] }),
      'R13:escalate',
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
    };
    expect(rule(failing({ failureClass: { implementation_bug: 0.7 }, supervisorDecision: decision }))).toBe(
      'R8:rework',
    );
    expect(
      rule(failing({ cycle: 3, failureClass: { implementation_bug: 0.7 }, supervisorDecision: decision })),
    ).toBe('R8:escalate');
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
