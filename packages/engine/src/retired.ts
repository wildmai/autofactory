// Docs/decisions/0068: rules the factory no longer has (the change-size limit, 0066) live on in text written while they
// existed: plan goals, criteria and assumptions, decision reasons, findings, reports. That text is history; it must
// not steer agents, and a criterion about it can no longer be proven.

/** Text about the retired change-size limit: the check, its setting, or a limit on changed lines. */
const RETIRED_RULE =
  /\bdiff[_ ]size\b|\bmax_diff_lines\b|\b(?:change|diff)[- ]size\s+(?:limit|check|guardrail|cap|rule)\b|\b(?:changed|diff)[- ]lines?\s+(?:limit|cap|budget|guardrail)\b|\b(?:max(?:imum)?|at most|under|below|fewer than|less than|<=?|≤)\s*\d+\s+(?:added\s*\+\s*removed\s+|changed\s+|diff\s+)lines?\b/i;

export const mentionsRetiredRule = (text: string): boolean => RETIRED_RULE.test(text);

/** A criterion that only checks the retired limit: it is not shown, judged or required any more. */
export const isRetiredCriterion = (c: { text: string }): boolean => mentionsRetiredRule(c.text);

export const RETIRED_RULES_HEADING = '## Rules that no longer apply';

export const RETIRED_RULES_NOTICE = [
  RETIRED_RULES_HEADING,
  'The factory has no change-size limit any more: there is no `diff_size` check and no `max_diff_lines` setting. Text above that was written while it existed (a goal, criterion, assumption, note, finding or report about the size of the change, splitting work to stay under a line limit, or proving it) is history: ignore it. Do not look for the limit, prove it, or keep a change small for its sake; do what the issue and the remaining criteria ask.',
].join('\n\n');

/**
 * Adds the notice to a briefing that mentions the retired limit, before its `## Output` section (or at the end).
 * A briefing that does not mention it is returned unchanged.
 */
export function withRetiredNotice(prompt: string): string {
  if (prompt.includes(RETIRED_RULES_HEADING)) return prompt;
  if (!mentionsRetiredRule(prompt)) return prompt;
  const at = prompt.lastIndexOf('\n## Output');
  if (at < 0) return `${prompt.trimEnd()}\n\n${RETIRED_RULES_NOTICE}\n`;
  return `${prompt.slice(0, at)}\n${RETIRED_RULES_NOTICE}\n${prompt.slice(at)}`;
}
