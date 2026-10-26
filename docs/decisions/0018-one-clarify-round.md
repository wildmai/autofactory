# 0018 — One round of clarifying questions, then plan with best practice

Status: accepted (live run on 189-sketch/wildcode GH #37)

## Problem

Section 6.1 sends every auto-routed triage with readiness ≤ 2 to `needs_info`, and a human reply sends the item
back to triage. Nothing ends the loop. On GH #37 the owner answered the first questions with "pick the projects
yourself, decide the rest; the goal is to let visitors get to know me". Triage scored readiness 2 again and
the analyst asked five more questions, mostly about what the owner had just handed over. The owner meant "use
best practice", and the only way out was to keep replying.

## Decision

The factory asks once per work item. When a person has already replied to the clarifying questions (the item
has a `needs_info → triaging` transition on `comment.added`), a `triage.routed` with route auto and readiness ≤ 2
goes to `planning` like readiness ≥ 3, for the same buildable kinds. Out-of-scope, duplicate, supervisor and human
routes are unchanged.

- The engine derives `questionsAnswered` from the events table when it applies `triage.routed`, so the state
  machine stays a pure function of its context.
- When the item is planned with readiness ≤ 2, the supervisor briefing says that the questions were asked
  and answered once, and that it must decide the open points with common best practice for the repository and
  the goal in the issue. It must not ask again. It names every decision as an assumption in the plan, so a
  person can correct it with `/factory replan <note>`, and passes the decisions to the first task. The feature
  playbook's `spec_when_readiness_below: 4` still puts an analyst spec task first, which writes those decisions
  down before anything is built.
- The clarify comment says the factory asks only once, and that whatever the reply leaves open or hands back
  is decided with best practice and listed in the plan.

## Not changed

The first round is unchanged: readiness ≤ 2 still asks. The rule depends only on a reply, not on what the reply
says, so it needs no model to read "you decide". Approval (`approval: required` playbooks) still stops before
merge, so a best-practice guess is reviewed by a person before it lands.
