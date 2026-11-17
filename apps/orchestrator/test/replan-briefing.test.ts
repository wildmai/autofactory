import { describe, expect, it } from 'vitest';
import { reportFacts } from '../src/jobs/work';
import { CONVERGE_RULE, decisionsSection, oldPlanSection, taskReportsSection } from '../src/replan-briefing';

const report = {
  status: 'partial',
  summary: 'Added the card but the test fails',
  files_changed: ['site/index.html'],
  commands_run: [{ cmd: 'node --test', exit_code: 1 }],
  acceptance: [
    { id: 'AC1', met: true, evidence: 'index.html:40' },
    { id: 'AC2', met: false, evidence: 'tests/site.test.mjs fails on the link' },
  ],
  open_questions: ['Which link?'],
  risks: [],
  follow_ups: [],
  wait: null,
};

describe('replan briefing (docs/decisions/0073)', () => {
  it('describes the old plan without JSON', () => {
    const s = oldPlanSection(
      {
        summary: 'Add a card',
        assumptions: ['Chinese text'],
        tasks: [{ key: 'fe', role: 'frontend', goal: 'Edit site/index.html', allowed_paths: ['site/**'] }],
      } as never,
      [
        {
          key: 'fe',
          role: 'frontend',
          state: 'deciding',
          cycle: 2,
          criteria: [{ id: 'AC1', text: 'has a card' }],
        },
      ],
    );
    expect(s.full).toContain('### fe (frontend) — deciding, cycle 2');
    expect(s.full).toContain('Paths: site/**');
    expect(s.full).not.toContain('{');
    expect(s.reduced).toContain('- fe (frontend): deciding');
  });

  it('keeps the facts of a report: unmet criteria with evidence, questions; accepted tasks in a line', () => {
    const s = taskReportsSection([
      { key: 'fe', role: 'frontend', state: 'deciding', output: report },
      {
        key: 'qa',
        role: 'tester',
        state: 'accepted',
        output: { ...report, status: 'done', summary: 'Tests added' },
      },
    ]);
    expect(s.full).toContain('Not met: AC2 (tests/site.test.mjs fails on the link)');
    expect(s.full).toContain('Open questions: Which link?');
    expect(s.full).not.toContain('AC1 (index.html:40)');
    expect(s.full).toContain('### qa (tester, accepted)\nTests added');
    expect(s.full.length).toBeLessThan(JSON.stringify([report, report], null, 1).length);
  });

  it('collapses repeated decisions', () => {
    const d = { action: 'rework', decidedBy: 'supervisor', reason: 'Fix the link', taskKey: 'fe' };
    expect(decisionsSection([d, d, d]).full).toContain('- fe: rework (by supervisor) — Fix the link (×3)');
  });

  it('tells the replan to converge', () => {
    expect(CONVERGE_RULE).toContain('keep every accepted task');
  });

  it("gives the supervisor the report's facts, not its JSON", () => {
    const text = reportFacts(report);
    expect(text).toContain('partial: Added the card but the test fails');
    expect(text).toContain('`node --test` (exit 1)');
    expect(text).not.toContain('"acceptance"');
    expect(reportFacts(null)).toBe('none');
  });
});
