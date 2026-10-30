// Docs/decisions/0039: a supervisor's free-text triage kind becomes a work kind, and a review's evidence reaches the
// acceptance judge.
import { describe, expect, it } from 'vitest';
import { reviewClaim } from '../src/strategies/jev';
import { triageKind } from '../src/strategies/supervisor';

describe('triageKind', () => {
  it('keeps a kind and maps other words to the closest one', () => {
    expect(triageKind('bug')).toEqual({ kind: 'bug', exact: true });
    expect(triageKind(' Feature ')).toEqual({ kind: 'feature', exact: true });
    expect(triageKind('enhancement')).toEqual({ kind: 'feature', exact: false });
    expect(triageKind('enhancement (site redesign + content addition)')).toEqual({
      kind: 'feature',
      exact: false,
    });
    expect(triageKind('bugfix')).toEqual({ kind: 'bug', exact: false });
    expect(triageKind('documentation')).toEqual({ kind: 'docs', exact: false });
    expect(triageKind('out of scope')).toEqual({ kind: 'out_of_scope', exact: false });
  });
});

describe('reviewClaim', () => {
  const review = {
    verdict: 'approve' as const,
    summary: '| AC1 | met | site/index.html:111 |',
    findings: [
      {
        severity: 'minor' as const,
        file: 'a.css',
        line: 3,
        title: 'spacing',
        detail: 'd',
        criterion_id: 'AC2',
      },
    ],
  };

  it('gives each criterion the verdict, its findings and the summary', () => {
    const c = reviewClaim(review, 'AC1')!;
    expect(c.met).toBe(true);
    expect(c.evidence).toContain('Review verdict: approve.');
    expect(c.evidence).toContain('No findings on AC1.');
    expect(c.evidence).toContain('site/index.html:111');
    expect(reviewClaim(review, 'AC2')!.evidence).toContain('Findings on AC2: minor: spacing (a.css:3).');
  });

  it('is not met when the review asks for changes or a severe finding names the criterion', () => {
    expect(reviewClaim({ ...review, verdict: 'request_changes' }, 'AC1')!.met).toBe(false);
    const severe = { ...review.findings[0]!, severity: 'major' as const, criterion_id: 'AC1' };
    expect(reviewClaim({ ...review, findings: [severe] }, 'AC1')!.met).toBe(false);
  });

  it('is nothing for a work report', () => {
    expect(reviewClaim(null, 'AC1')).toBeNull();
    expect(reviewClaim({ status: 'done', summary: 's' } as never, 'AC1')).toBeNull();
  });
});
