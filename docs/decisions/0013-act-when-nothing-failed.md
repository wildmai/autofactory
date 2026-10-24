# 0013 — Act when nothing failed

Status: accepted (first live GitHub run, 189-sketch/wildcode). Amends the order of section 6.3.

## Problem

Section 6.3 runs `act.failure_class` (R7) whenever R5 does not accept, and R7 escalates when the top class is
below the supervisor threshold. R8, which sends "any acceptance answer in that band" to the supervisor, comes
after R7. On a run where nothing failed — every required check passed, the report says `done`, the review (if
any) approves without blocker or major findings — and only an acceptance answer is short of the auto threshold,
there is no failure to classify. Jev's answer is then naturally spread out, R7 escalates, and R8 is never reached.

In the live run this escalated three of four times on good work: the frontend task (all checks green, answers
0.51–0.70), its no-change rerun, and the reviewer task (verdict approve, five minor findings, one answer at 0.40).

## Decision

After R6 and before R7: when the required checks pass, the report status is `done` and the review is not
`request_changes` with no blocker or major finding, the supervisor `decide` run chooses, and its action is applied
as R8 (with R8's limits: never accept with a failed check, no rework past `max_cycles`). `act.failure_class` is
not asked. The supervisor briefing says the failure class was not asked and why.

Runs with a real failure keep R7–R13 unchanged. R5 still accepts without the supervisor when every answer is at
or above the auto threshold.
