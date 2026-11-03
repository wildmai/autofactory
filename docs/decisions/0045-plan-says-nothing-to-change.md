# 0045 — A plan can say nothing needs to change, and planning sees the real check commands

Status: accepted. Adds `no_change` to `plan.schema.json` (section 12), a `plan.no_change` row to the section 6.1 table
(planning and replanning → rejected), a check section to the section 11 plan briefing, and relaxes the 11.1 rule
"at least one task" for such a plan. Found by the benchmark (0043): `wildcode-404-home` on Claude Haiku 4.5.

## Problem

1. **Nothing to do still made four tasks.** The issue asked for a "back home" button on the 404 page; the page already
   has one (`site/404.html`, "回到首页" linking to `./`). The supervisor saw it: its own plan's first risk was "404
   page may already have the button fully implemented, making tasks verification-only". It still planned a spec, a
   styling check, a tester and a reviewer, because a plan had to have tasks. That is four agent runs, their
   judgments, merges and a pull request a person must review, for no change.
2. **Goals named commands the project does not have.** The same plan told agents to run `pnpm test` and
   `pnpm test:unit` in a repository whose check is `node --test tests/*.test.mjs`. The plan briefing listed limits,
   roles and the repository map, but not the commands the factory runs.

## Decision

1. **`no_change`.** The plan schema has a required `no_change: string | null`. When the code already does what the
   issue asks, the supervisor sets it to the reason a person can check, naming the files and lines, and returns no
   tasks. Code validates: a reason is not blank and comes with no tasks; nothing else of 11.1 applies to it (no
   playbook roles are required for work that is not done). With `no_change: null` every rule applies as before,
   including "the plan has no tasks".
2. **The item is rejected with the evidence.** `planning + plan.no_change → rejected`, posting "found nothing to
   change: <reason>" and how to overrule it. From replanning, the same, also clearing the attention item and closing
   the sub-issues of the old plan: a replan can conclude this from what its tasks found, such as a bug that does not
   reproduce. `rejected` is chosen over `done` because a person may disagree: `/factory replan <what you see>` plans
   it (0036), and the poll reads comments on rejected items.
3. **The plan briefing says how to use it**, and that tasks that only confirm nothing needs to change are not a
   plan.
4. **The plan briefing lists the check commands** (`## Checks`, from `commandChecks`), and tells the supervisor to
   name those commands in goals and criteria and no others.

## Consequences

- Plans in tests and the skeleton strategy carry `no_change: null`. Codex accepts the field: strict mode needs every
  property required, and a nullable type is how the schemas say optional (section 12).
- A wrong `no_change` costs one rejection comment that a person answers with `/factory replan`, instead of a pull
  request with no change in it.
