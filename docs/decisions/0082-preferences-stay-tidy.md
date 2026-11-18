# 0082 — What the factory remembers stays tidy: a weekly review merges and supersedes preferences

Status: accepted; amended by 0086. Extends 0048 (project preferences). Adds the `preference_review` contract (section 12), the
`factory:preferences` built-in schedule (section 15), the `restore` command (section 7.5),
`preferences.retired_reason` (section 5, migration 0012) and a Preferences card in the console's Settings. Prompted by
Anthropic's "Building always-on agents" (November 2026): a later process reviews what the agent stored, replacing
outdated entries, so memory stays accurate as it grows.

## Problem

Preferences (0048) only grow: each reply from a person may add up to three, and nothing else changes them.

1. **Duplicates.** The same decision comes back in other words from another issue ("copy stays Chinese",
   "keep the UI text in Chinese"), and both are carried in every briefing.
2. **Contradictions.** A later decision that reverses an earlier one ("put new projects at the top" after "keep the
   list alphabetical") leaves both active; agents get both and pick one.
3. **Silent loss.** Briefings carry the newest 30 active preferences. Past that, the oldest are still active but no
   agent sees them, and nobody is told.
4. **Out of sight.** The list exists only in issue comments and an API; people cannot see or restore it in one place.

## Decision

1. **A weekly review.** `factory:preferences` (Mondays 09:30, project time) runs the `preferences` maintenance job.
   It reviews a project that learns preferences (`policies.learn_preferences`) when it has at least two active
   preferences and one was recorded, retired or restored since its last review (`preferences.reviewed` events), so
   an unchanged list costs nothing.
2. **The supervisor proposes; code decides.** A short read-only supervisor run (the learn profile: light tier, low
   effort) gets every active preference, fenced as untrusted text (they were distilled from comments), and returns
   `preference_review`: `{ changes: [{ action, numbers, title, decision, reason }] }`.
   - `merge`: two or more preferences that say the same thing, or one that the other already covers, become one new
     preference (`title`, `decision`: no broader than what they said together).
   - `supersede`: exactly two numbers, the older first; the newer reverses the older, which is retired.

   Code applies only changes that keep to the rules: every number is active and used once, a merge names at least
   two, a supersede retires an older preference in favour of a newer one, merged text is cut like learnt text, and at
   most 10 changes per review. Anything else is dropped and logged. Nothing is retired on judgment alone: a
   preference goes only into another one or under a newer one.
3. **Applied at once, and undoable.** As with learning ("human in the loop at the top", 0048), people approve by not
   objecting. A merged preference is a new P-n by `review`; each retired one records who (`review`) and why
   (`merged into P-12`, `superseded by P-9`). `/factory restore P-n` (in a comment on any of the project's work items,
   from someone with write access) or Restore in the console makes a retired preference active again; forgetting the
   merged one is still `/factory forget`.
4. **Told and visible.** Each review that changed something opens one internal issue (when internal work is shown as
   issues) listing the changes and how to undo them, and records `preference.merged` / `preference.superseded`
   events. Settings in the console gets a Preferences card: active ones with Forget, retired ones with why and Restore,
   and a note when more are active than briefings carry.

## Consequences

- One light supervisor run per project per week, only when its preferences changed.
- The role retro (0015) already reviews each role's misses weekly; this decision does not add other mining across
  runs.
- The review cannot invent preferences, widen one, or retire one without a replacement, so a bad review costs a
  `/factory restore`.
- Tests: orchestrator preference-review (only valid changes applied, merged and superseded rows with their reasons,
  the internal issue, the cursor and the skips, restore, the fenced briefing, the `restore` command), contracts (the
  new schema follows the strict-mode rules), and fake e2e (the scheduled job runs the supervisor through the harness,
  merges, opens the issue, and the console's Restore undoes it).
