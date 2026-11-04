# 0049 — Replan when a task's done work only went outside the plan's paths

Status: accepted. Adds rule P1 to section 6.3, between R4 and R5. Found by the benchmark on GitHub (0047):
`wildcode-add-project` on Claude Haiku 4.5, issue 189-sketch/wildcode#167.

## Problem

The plan gave the frontend task `site/projects.html`. Adding the project card there makes the repository's own test
`tests/public-repo-links.test.mjs` fail unless the new repository joins its allowlist, so the agent changed that
test too, correctly. The `forbidden_paths` check failed ("1 file(s) outside allowed paths"). R8 and then the
supervisor's recoveries (R14) chose rework three times, asking the agent to undo a change the project needs; R6
escalated on the repeated failure class. $0.57 and seven minutes for an item a person then has to fix.

## Decision

**P1:** when the run's report is `done`, the only failed required check is `forbidden_paths`, and every file outside
the task's allowed paths is one policy allows (none matches `policies.forbidden_paths`), the plan scoped the task too
narrowly: **replan**, naming the files, so the supervisor gives those paths to a task or says in the plan why they
must not change. P1 uses the item's reopen budget (`policies.max_reopens`, shared with F1, F2, C2 and C3), so it
cannot loop. A file forbidden by policy is never widened this way: those runs go through the rules as before.

## Consequences

- The supervisor's replan sees the reason in "Decisions so far", with the files.
- A task that strays outside its paths for no good reason costs one replan instead of reworks; the replan can still
  keep the paths and tell the task to stay inside them.

## Addendum: the replan keeps the files with the task

The first GitHub run with P1 (wildcode#186) replanned as intended, but the supervisor kept the card in
`T1-frontend-add-card` and gave the allowlist to a later tester task. T1's own required test still needed the
allowlist, so P1 fired again on the next plan, and again. Splitting the work cannot help when a task's own checks need
the files.

So P1 records the files in its `decision.created` event (`task_key`, `paths`), its reason says they belong in the same
task, and code makes it so: when a replan keeps a task under the same key, the files P1 found it needed (and policy
allows) are added to that task's `allowed_paths` before the plan is validated, with an assumption in the plan saying
so (`widenNeededPaths`). The planner still decides the split; a task under a new key gets nothing added.
