import { describe, expect, it } from 'vitest';
import { type ResultLike, compare, renderMarkdown, summarize, toBaseline } from '../src/report';

const r = (
  id: string,
  success: boolean,
  costUsd: number,
  over: Partial<ResultLike['metrics']> = {},
): ResultLike => ({
  id,
  success,
  reason: success ? 'hidden tests pass' : 'hidden tests fail',
  model: 'claude-haiku-4-5',
  outcome: { finalState: success ? 'awaiting_approval' : 'escalated', escalations: success ? 0 : 1 },
  metrics: {
    costUsd,
    minutes: 10,
    runs: 5,
    failedRuns: 0,
    humanTouches: 0,
    commentsPosted: 2,
    decisions: ['R5 accept T1'],
    triageKind: 'feature',
    ...over,
  },
});

describe('bench report (docs/decisions/0043)', () => {
  it('summarizes pass rate, cost, replies and escalations', () => {
    const s = summarize([r('a', true, 1), r('b', false, 2, { humanTouches: 1 })]);
    expect(s).toMatchObject({
      runs: 2,
      passed: 1,
      successRate: 0.5,
      costUsd: 3,
      humanTouches: 1,
      escalations: 1,
    });
  });

  it('flags a lower pass rate and a large cost increase, not noise', () => {
    const baseline = toBaseline([r('a', true, 1), r('b', true, 1), r('c', true, 1)]);
    const now = [r('a', false, 1), r('b', true, 1.6), r('c', true, 1.2), r('new', false, 9)];
    expect(compare(now, baseline)).toEqual([
      { id: 'a', kind: 'success', detail: 'passed 0/1, baseline 1/1' },
      { id: 'b', kind: 'cost', detail: '$1.60 per run, baseline $1.00' },
    ]);
  });

  it('averages repeated attempts in a baseline', () => {
    expect(toBaseline([r('a', true, 1), r('a', false, 3)]).tasks.a).toEqual({
      attempts: 2,
      passed: 1,
      meanCostUsd: 2,
      meanMinutes: 10,
    });
  });

  it('renders a table and the comparison', () => {
    const md = renderMarkdown(
      [r('a', true, 1), r('b|x', false, 2)],
      [{ id: 'b|x', kind: 'success', detail: 'd' }],
    );
    expect(md).toContain('1/2 passed (50%)');
    expect(md).toContain('| a | pass |');
    expect(md).toContain('b\\|x');
    expect(md).toContain('- **b|x** (success): d');
  });
});
