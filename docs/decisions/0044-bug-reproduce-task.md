# 0044 — A bug's reproduce task is accepted with its new test failing

Status: accepted. Changes how section 6.3's R5 and R8 see a check (not the rules themselves) and adds two sections
to the section 8.3 worker briefing. Found by the first benchmark run (0043), `bug-paginate` on Claude Haiku 4.5.

## Problem

The bug playbook (section 11.2) has a tester reproduce the bug with a failing test before a developer fixes it, and
`reproduce_first` makes every plan do so. The tester did exactly that: its new test failed on the current code. But
the project's test command is a required check, so the task's checks failed. R8 sent it back: "Supervisor accepted,
but a required check failed". The tester could only make the check pass by weakening its own test. R10 then replanned
("the plan is wrong"), and the new plan had the same reproduce task. On the benchmark the item looped
in_progress → replanning twice in eight minutes before it was stopped.

Every bug on a project with a test check could hit this loop.

## Decision

1. **The reproduce task.** In a `bug` work item, a tester task that no developer task comes before, and that some
   developer task builds on, is the reproduce task (`reproduceTaskKeys` in `packages/engine/src/plan.ts`). A tester
   that runs after the fix is not one.
2. **Its test check is not required.** `checksJob` records the reproduce task's `test` check as optional, with the
   reason in its summary. Every other check (build, lint, typecheck, forbidden paths, diff size, custom checks) stays
   required, and `check.acceptance` still judges the task's criteria, which say the new test fails on the current
   code.
3. **The briefings say so.** The reproduce task's briefing has a "Reproduce the bug" section: write the smallest test
   that fails for the reason the issue gives, do not change application code, keep every existing test passing, and
   report `blocked` with the evidence if the behavior is already correct. A developer task that builds on a reproduce
   task gets "Make the failing test pass", naming that task, without changing or weakening its test.

## Consequences

- The integration branch is red between the reproduce task's merge and the fix's merge. Each task branches from the
  integration head, so the fix task starts with the failing test and its own required test check passes only once
  the bug is fixed. The full checks run on the integration branch only after every task is accepted.
- A report that the bug does not reproduce still ends in `blocked` and an escalation. Ending such an item quietly is a
  separate change.
