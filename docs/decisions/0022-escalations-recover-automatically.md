# 0022 — Escalations recover automatically; only the budget and a question for the author wait for a person

Status: accepted (follows GH #48 and GH #60 on 189-sketch/wildcode)

## Problem

The goal is that the factory finishes an issue on its own, and asks a person only to clarify the issue. Section 6.3
escalates in many places that do not need a person: a second crash (R2) or invalid report (R3), an agent blocked
with questions it could answer by best practice (R4, R11), a repeated or unclear failure (R6, R7), no cycles left
(R13), and a supervisor `decide` that escalates to ask which way to continue (R8). On GH #60 the supervisor
escalated T5 because the frontend agent could not run `node -e` to attach evidence, and offered a person two ways
forward it could have picked itself. Separately, R8 dropped the supervisor's `rework_instructions`: the agent's next
cycle saw only the decision's reason.

## Decision

- **R14 recover.** When Act's outcome is `escalate` and it does not wait for a person, the Act job runs the
  supervisor in `Mode: recover` with the escalation (rule, reason, the agent's questions) and the usual briefing,
  and applies its decision as R14 (`decided_by = supervisor`):
  - `accept` only when the run succeeded and every required check is ok; otherwise it becomes `rework`.
  - `rework`, `retry` and `replan` as usual (`rework` may go past `max_cycles`; the recovery limit bounds it).
  - `escalate` with `question_for_human`: a question only the issue's author can answer, posted on the issue.
    Without one, the item escalates with "the supervisor gave up".
- **What waits for a person:** R1 (the budget is a person's limit) and R8 with a `question_for_human`. The decide
  and recover prompts say to escalate only for information only the issue's author can give, never to choose
  between ways to continue, for a tool the agent lacked, or for evidence it could not attach.
- **Limit:** `policies.auto_recoveries` (default 3) R14 decisions per work item. When they are used up, the
  escalation goes to a person and its reason says so. `0` restores the old behaviour.
- **Rework instructions:** R8 and R14 rework put `Instructions: <rework_instructions>` in the decision's reason,
  which is the supervisor note the next cycle's prompt shows.

## Not changed

Work-item escalations that are not a task's Act outcome still go to a person: a second invalid plan, a failed
integration (0004), a merge conflict with no cycles left, and the budget. The decision schema (section 12) is
unchanged.
