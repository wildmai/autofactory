import { compileInvestigationPrompt } from '@factory/engine';
import { describe, expect, it } from 'vitest';
import { type Investigation, answerOf, investigationsSection } from '../src/investigate';
import { criteriaFacts } from '../src/jobs/work';
import { scopedTools } from '../src/strategies/role-run';
import { NO_CHANGE_RULE, TEAM_RULES, canAskMore, nextInvestigation } from '../src/strategies/supervisor';

// Docs/decisions/0066: the supervisor coordinates and judges; the agents investigate and execute.
describe('supervisor scopes', () => {
  const role = {
    allow: [
      'Read',
      'Grep',
      'Glob',
      'Bash',
      'Bash(gh issue view:*)',
      'WebFetch',
      'WebSearch',
      'Task',
      'Skill',
    ],
    deny: ['Edit', 'Write', 'Bash(git push:*)'],
  };

  it('judges from files alone: no commands, subagents or web', () => {
    const t = scopedTools(role, 'judge');
    expect(t.allow).toEqual(['Read', 'Grep', 'Glob', 'Skill']);
    expect(t.deny).toEqual(
      expect.arrayContaining(['Edit', 'Write', 'Bash', 'Task', 'Agent', 'WebFetch', 'WebSearch']),
    );
  });

  it('plans from files and the web, without running commands or starting subagents', () => {
    const t = scopedTools(role, 'plan');
    expect(t.allow).toEqual(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Skill']);
    expect(t.deny).toEqual(expect.arrayContaining(['Bash', 'Task', 'Agent']));
    expect(t.deny).not.toContain('WebFetch');
  });

  it('plans from a few files and hands the investigation to the tasks', () => {
    expect(NO_CHANGE_RULE).toMatch(/not the investigation a task will do/);
    expect(TEAM_RULES).toContain('Put technical discovery in the first task');
    expect(TEAM_RULES).toContain('only if a specific missing fact prevents assigning any useful task');
    expect(TEAM_RULES).toMatch(/do not plan tasks that re-verify, re-review or write up accepted work/);
  });

  it("puts each criterion's text, Jev's answer and the agent's evidence on one line for decide", () => {
    const facts = criteriaFacts(
      {
        acceptance: [
          { id: 'AC1', text: 'GET /export returns CSV' },
          { id: 'AC2', text: 'empty export has a header row' },
        ],
      },
      [
        { id: 'AC1', p: 0.92 },
        { id: 'AC2', p: 0.55 },
        { id: 'report_consistent', p: 0.9 },
      ],
      {
        acceptance: [{ id: 'AC1', met: true, evidence: 'src/export.ts:12; npm test passes' }],
      },
    );
    expect(facts.split('\n')).toEqual([
      '- AC1: GET /export returns CSV | Jev 0.92 | agent: met — src/export.ts:12; npm test passes',
      '- AC2: empty export has a header row | Jev 0.55 | agent: no claim',
      '- report_consistent (the report matches the change) | Jev 0.90',
    ]);
  });
});

describe('the supervisor delegates commands to agents (0067)', () => {
  const inv = (over: Partial<Investigation> = {}): Investigation => ({
    role: 'tester',
    request: 'Run npm test on the task branch and say which tests fail.',
    status: 'succeeded',
    answer: '2 of 14 fail: export empty, export unicode.',
    runId: 'r1',
    costUsd: 0.4,
    ...over,
  });

  it('runs a new request, and refuses a repeat or one after a free or skipped investigation', () => {
    expect(nextInvestigation(null, [])).toBe('none');
    expect(nextInvestigation({ role: null, request: '  ' }, [])).toBe('none');
    expect(nextInvestigation({ role: 'backend', request: 'Reproduce the bug' }, [])).toEqual({
      role: 'backend',
      request: 'Reproduce the bug',
    });
    const one = [inv()];
    expect(nextInvestigation({ role: null, request: 'Is the repo public?' }, one)).toMatchObject({
      request: 'Is the repo public?',
    });
    expect(
      nextInvestigation(
        { role: null, request: 'run npm test on the task branch and say which tests fail.' },
        one,
      ),
    ).toBe('refused');
    expect(canAskMore([inv({ costUsd: 0 })])).toBe(true);
    expect(canAskMore([inv({ status: 'skipped', costUsd: 0 })])).toBe(false);
    expect(nextInvestigation({ role: null, request: 'Anything else' }, [inv({ costUsd: 0 })])).toMatchObject({
      request: 'Anything else',
    });
  });

  it('hands the supervisor each answer, and says when it must decide with what it has', () => {
    const more = investigationsSection([inv()], true);
    expect(more).toContain('### 1. tester: Run npm test on the task branch');
    expect(more).toContain('2 of 14 fail');
    expect(more).toContain('Decide now unless a different fact is still missing.');
    expect(investigationsSection([inv({ costUsd: 0 })], false)).toContain(
      'No further investigation is available',
    );
  });

  it("reads the agent's report as an answer with its commands", () => {
    expect(
      answerOf(
        {
          status: 'done',
          summary: 'The bug reproduces.',
          files_changed: [],
          commands_run: [{ cmd: 'npm test', exit_code: 1 }],
          acceptance: [],
          open_questions: [],
          risks: [],
          follow_ups: [],
          wait: null,
          findings: [],
        },
        'succeeded',
        null,
      ),
    ).toBe('The bug reproduces.\nCommands: `npm test` (exit 1)');
    expect(answerOf(null, 'timeout', 'timed out after 600 s')).toBe(
      'The agent could not answer (timeout: timed out after 600 s).',
    );
  });

  it('tells the agent to do only what was asked, change nothing and stop with the answer', () => {
    const p = compileInvestigationPrompt({
      workItemKey: 'GH #6',
      purpose: 'deciding what happens next with task fix',
      request: 'Run npm test and report the failures.',
      checks: [{ name: 'test', command: 'npm test', required: true }],
      issue: { key: 'GH #6', title: 't', body: 'b', comments: [] },
      nonce: 'n',
    });
    expect(p).toContain('# Investigation for GH #6');
    expect(p).toContain(
      'The supervisor is deciding what happens next with task fix. It does not run commands; it asks you.',
    );
    expect(p).toContain('## The request\n\nRun npm test and report the failures.');
    expect(p).toMatch(/Do not change files/);
    expect(p).toMatch(/Stop as soon as you have the answer/);
  });
});
