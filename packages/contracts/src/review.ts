import type { Review } from './generated/types';

/** A review must be actionable before its verdict can authorize another agent's work or rework. */
export function reviewOutputErrors(review: Review): string[] {
  const errors: string[] = [];
  if (!review.summary.trim()) errors.push('Explain the review conclusion against the supplied criteria.');
  if (review.verdict === 'request_changes' && !review.findings.length)
    errors.push(
      'A request_changes verdict needs actionable findings with the concrete problem and required correction.',
    );
  if (review.findings.some((finding) => !finding.title.trim() || !finding.detail.trim()))
    errors.push('Each finding needs a specific problem and the correction needed to meet the criteria.');
  if (review.verdict === 'approve' && review.findings.some((finding) => finding.severity !== 'minor'))
    errors.push('An approving verdict cannot contain an unresolved major or blocker finding.');
  return errors;
}
