# 0067 - The supervisor has an agent run the commands it needs

Decision dispatch now requires the explicit `investigate` action described in [0112](0112-explicit-investigation-action.md).

Status: accepted. Changes section 11 (the supervisor's modes) and section 12 (`plan` and `decision` gain
`investigate`). Builds on 0066.

## Problem

Since 0066 the supervisor runs no commands: it plans and judges from the briefing. But some plans and decisions do
depend on a command's result or a fact no file shows: does the reported bug reproduce, do the tests pass on the
default branch, which test fails on the task branch, is a repository public. Without a way to get them, the
supervisor guessed, or planned a whole task just to find out, or sent the task back with "prove it".

## Decision

When the supervisor needs a command run, it asks an agent:

- `plan` and `decision` have a required `investigate`: `null`, or `{ role, request }`, the worker role to ask (`null`:
  the tester) and what to run or find out and report.
- The factory runs that role's agent (a published worker role available on the host; otherwise the tester; never the
  checker or a control role) in a throwaway worktree, with the role's own tools and the project's check commands:
  at the task's branch when deciding on a task, at the default branch when planning, at the integration branch when
  replanning. The agent gets the request, the issue and the rule to do only what was asked, change nothing and stop
  with the answer. Its run is a `worker` run of the work item without a task, labelled `investigate`; it is counted
  in spend and shows in the Timing tab.
- The supervisor is then asked again with a `## Investigations you asked for` section holding every request and
  answer of this plan or decision, and plans or decides with them.
- Cost ends the loop, as everywhere (0063): another investigation may run while the last one spent something and
  the budget allows. A repeated request, or one after an investigation that spent nothing or was skipped for the
  budget, is refused: a decision escalates to a person, a plan is rejected with that reason.
- The supervisor's tool scopes (0066) stay: it never runs a command itself.

## Consequences

- A plan or decision that needs a fact costs one more agent run and one more supervisor run, instead of a guess or a
  whole extra task.
- Supervisor outputs scripted for tests carry `investigate: null`.
