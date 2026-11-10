import { describe, expect, it } from 'vitest';
import { compileCheckerPrompt, compileWorkerPrompt } from '../src/briefing';
import { itemCriteria } from '../src/check';
import {
  RETIRED_RULES_HEADING,
  isRetiredCriterion,
  mentionsRetiredRule,
  withRetiredNotice,
} from '../src/retired';

// Docs/decisions/0068: text about the retired change-size limit no longer steers agents.
describe('retired rules', () => {
  it('recognises the change-size limit, and nothing else', () => {
    for (const t of [
      'The diff_size check passes',
      'diff size stays green',
      'max_diff_lines is respected',
      'Keep the change under 800 changed lines',
      'at most 800 added + removed lines',
      'each task stays below the changed-lines limit',
      'the remaining diff-size guardrail',
    ])
      expect(mentionsRetiredRule(t), t).toBe(true);
    for (const t of [
      'node --test passes',
      'each function is at most 40 lines',
      'git diff main...HEAD -- tests/ shows no removed assertion',
      'the tree hashes are identical',
      'plan at most 2 tasks',
    ])
      expect(mentionsRetiredRule(t), t).toBe(false);
  });

  it('adds the notice once, before the output section, only when the briefing mentions the limit', () => {
    const p = '# Task\n\nGoal: keep diff_size green.\n\n## Output\n\nReport.\n';
    const out = withRetiredNotice(p);
    expect(out.indexOf(RETIRED_RULES_HEADING)).toBeLessThan(out.indexOf('## Output'));
    expect(withRetiredNotice(out)).toBe(out);
    expect(withRetiredNotice('# Task\n\nGoal: add greet().\n')).toBe('# Task\n\nGoal: add greet().\n');
  });

  it('drops criteria about the limit from what an agent must meet, and says the rest of the old text is history', () => {
    const issue = { key: 'GH #6', title: 't', body: 'b', comments: [] };
    const p = compileWorkerPrompt({
      task: {
        key: 'mv',
        title: 'Move the helpers',
        goal: 'Move src/a.js to src/lib/a.js unchanged, so the diff_size check stays under its limit.',
        cycle: 1,
        criteria: [
          { id: 'AC1', text: 'git tree hashes of the moved files are identical' },
          { id: 'AC2', text: 'The diff_size check passes (under 800 changed lines)' },
        ],
        allowedPaths: ['src/**'],
      },
      workItemKey: 'GH #6',
      forbiddenPaths: [],
      dependencies: [],
      issue,
      nonce: 'n',
    });
    expect(p).toContain('AC1: git tree hashes');
    expect(p).not.toContain('AC2:');
    expect(p).toContain(RETIRED_RULES_HEADING);
    expect(isRetiredCriterion({ text: 'The diff_size check passes' })).toBe(true);
    const checker = compileCheckerPrompt({
      workItemKey: 'GH #6',
      planSummary: 's',
      tasks: [],
      criteria: itemCriteria([{ key: 'mv', acceptance: [{ id: 'AC2', text: 'diff_size passes' }] }]),
      checks: [],
      recheck: null,
      issue,
      nonce: 'n',
    });
    expect(checker).not.toContain('mv/AC2');
    expect(checker).toContain('ISSUE');
  });
});
