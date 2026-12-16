import { describe, expect, it } from 'vitest';
import { stageOf, valueText } from '../src/stage-value';

describe('stage value (0131)', () => {
  it('places each run in its stage', () => {
    const run = (kind: string, label: string | null, task: string | null = null) => ({
      kind,
      label,
      task_id: task,
    });
    expect(stageOf(run('jev_fallback', 'fallback intake.triage'), false)).toBe('triage');
    expect(stageOf(run('supervisor', 'plan'), false)).toBe('plan');
    expect(stageOf(run('worker', null, 't1'), false)).toBe('work');
    expect(stageOf(run('jev_fallback', 'fallback check.acceptance'), false)).toBe('task judgments');
    expect(stageOf(run('supervisor', 'decide'), false)).toBe('task decisions');
    expect(stageOf(run('worker', 'prepare'), true)).toBe('prepare');
    expect(stageOf(run('worker', 'investigate'), true)).toBe('investigate');
    expect(stageOf(run('checker', null), true)).toBe('check');
    expect(stageOf(run('jev_fallback', 'fallback check.acceptance'), true)).toBe('item judgments');
    expect(stageOf(run('supervisor', 'decide item'), true)).toBe('item decisions');
  });

  it('says what share of the cost the work itself was', () => {
    const text = valueText({
      stages: [
        { stage: 'work', runs: 1, costUsd: 0.26, seconds: 93, effects: ['1 file change(s) reported'] },
        {
          stage: 'check',
          runs: 1,
          costUsd: 0.15,
          seconds: 15,
          effects: ['ran 2 command(s) itself, 0 failed'],
        },
      ],
      costUsd: 0.41,
      seconds: 108,
      workShare: { cost: 0.634, seconds: 0.861 },
    });
    expect(text).toContain('- check: 1 run(s), $0.15, 15s — ran 2 command(s) itself, 0 failed');
    expect(text).toContain('the work itself was 63% of the cost and 86% of the time');
  });
});
