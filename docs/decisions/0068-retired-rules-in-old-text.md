# 0068 — Text about a retired rule no longer steers the work

Status: accepted. Builds on 0066 (the change-size limit is gone).

## Problem

0.8.0 removed the `diff_size` check and `max_diff_lines`, but not the text written while they existed. Plans made
under the limit keep goals, criteria and assumptions about it ("split so each task stays under 800 changed lines",
"AC2: the diff_size check passes"); decision reasons, findings and task reports mention it. The factory copies that
text into every later briefing: the task's goal and criteria, the plan's assumptions (the team section of 0066),
the supervisor's note, findings, dependencies' evidence, and the replan briefing, from which new plans repeated it.
On a test machine running 0.8.0 an agent proved its first criterion and then went looking for "the remaining
`diff_size` guardrail". A criterion about the limit is worse: no check can prove it any more, so Jev judges it unmet
and the task reworks.

## Decision

- A criterion about the change-size limit (it names `diff_size`, `max_diff_lines`, a change-size or changed-lines
  limit, or a number of changed lines not to exceed) is retired: it is not shown to the agent or the checker, not
  asked of Jev, and answers stored for it no longer count in Act or in rework feedback.
- A new plan with such a criterion is rejected, with the reason, so the supervisor drops it and any split or goal that
  only served it.
- Every briefing (worker, checker, investigation, supervisor) that still mentions the limit gets a section, "Rules that
  no longer apply", before its output: the limit is gone; text about it is history; do not look for it, prove it, or
  keep a change small for its sake.

## Consequences

- Plans in progress keep their old goals as written; agents are told to ignore the part about the limit, and the
  criterion that would have failed is gone.
