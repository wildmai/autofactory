import type { NormalizedIssue } from './types';

export type TriggerPolicy = {
  label: string;
  allow_bot_assignment: boolean;
  require_write_access: boolean;
  ignore_bots: boolean;
};
export type TriggerDecision = { accepted: true } | { accepted: false; reason: string };

/**
 * Section 7.3 trigger policy, in code: the issue carries the trigger label or is assigned to the bot,
 * the author has write access, and the author is not a bot.
 */
export function evaluateTrigger(
  issue: NormalizedIssue,
  policy: TriggerPolicy,
  facts: { botLogin: string | null; authorHasWriteAccess: boolean },
): TriggerDecision {
  if (issue.state !== 'open') return { accepted: false, reason: 'issue is closed' };
  const labelled = issue.labels.includes(policy.label);
  const assigned =
    policy.allow_bot_assignment && facts.botLogin !== null && issue.assignees.includes(facts.botLogin);
  if (!labelled && !assigned)
    return { accepted: false, reason: `no "${policy.label}" label and not assigned to the bot` };
  if (policy.ignore_bots && issue.authorIsBot)
    return { accepted: false, reason: `author ${issue.author} is a bot` };
  if (policy.require_write_access && !facts.authorHasWriteAccess) {
    return { accepted: false, reason: `author ${issue.author} lacks write access` };
  }
  return { accepted: true };
}

/** The Webhook check's detail when there is no public URL: how often the reconcile poll looks instead. */
export function pollingDetail(seconds = 300): string {
  const every = seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
  return `no FACTORY_PUBLIC_URL; polling every ${every}`;
}

export const isBotLogin = (login: string): boolean => login.endsWith('[bot]');
