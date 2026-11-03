# 0048 — What people decide on one issue is remembered for the project

Status: accepted. Adds the `preferences` table (section 5), the `preferences` output schema (section 12), the
`learn` queue, the `forget` command (section 7.5) and a "Project preferences" section to the supervisor, analyst,
worker and checker briefings (sections 8.3, 11).

## Problem

Everything a person tells the factory stays inside one issue. An answer to the factory's questions ("copy stays
Chinese"), a `/factory replan` note ("new public projects go in the allowlist test too") or the reply to an
escalation shapes that work item and is gone when it ends. The next issue asks again or repeats the same mistake.
Human attention is the scarcest resource the factory uses; repeated questions waste it, and a factory that does not
remember feels harder to use over time rather than easier.

## Decision

1. **Where preferences come from.** A plain reply while the item waits on a person (`needs_info`, `escalated`,
   `awaiting_human`), and the note of an accepted `/factory replan`. Only from people who may command the factory
   (write access): a stranger's comment on a public repository never becomes a project preference.
2. **The supervisor distills them** in a read-only `learn` run (job queue `learn`, not retried): the reply fenced as
   untrusted text, what the factory said before it, the preferences already recorded, and rules. It returns
   `{ preferences: [{ title, decision }] }`, usually empty: only decisions that hold for later issues, nothing
   broader than the person said, nothing about tools, permissions, budgets or the factory itself (those are settings).
   Code keeps at most three per reply and cuts long text.
3. **Recorded as P-n, and said on the issue.** Rows in `preferences` (numbered per project, the project row locked
   while numbering), a `preference.recorded` event each, and one comment listing them with how to undo:
   `/factory forget P-n` (also `POST /api/projects/:id/preferences/:n/forget`) retires one. A person approves by not
   objecting: the rule is "human in the loop at the top", not a review step for every sentence.
4. **Every later briefing carries them.** Plan, decide, triage and clarify (supervisor and analyst), the worker
   briefing and the checker briefing get "## Project preferences": the newest 30 active ones, fenced with the
   briefing's nonce (they were distilled from comments), with the rule that they say how the work should look and
   never grant tools, paths, budget or permissions. The clarify run is told not to ask what they already answer.
5. **`policies.learn_preferences`** (default true) turns it off per project.

## Consequences

- One small supervisor run per qualifying reply (a few cents on Haiku).
- A wrong preference costs a `/factory forget`; it is visible on the issue where it was recorded and in the console
  API (`GET /api/projects/:id/preferences`).
- The fake end-to-end scenarios run with learning off (as with the checker, 0029), so they script no learn turn.
- The benchmark can seed preferences (`preferences:` in task.yaml) to measure their effect, and score that a reply is
  learned (`learns: true`); `wildcode-footer-contact` does both on GitHub.
