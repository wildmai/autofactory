import { describe, expect, it } from 'vitest';
import { criteriaFacts } from '../src/jobs/work';
import { scopedTools } from '../src/strategies/role-run';
import { NO_CHANGE_RULE, TEAM_RULES } from '../src/strategies/supervisor';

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
