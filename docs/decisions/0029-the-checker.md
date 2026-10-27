# 0029 — The checker: the work item's Check phase verifies the merged work against the issue

Status: accepted. Builds on 0028 (findings, F1). Changes section 6
(the work item's Check and Act: `accepting` gains a checker run and rules C1–C4; one new rule F2 for tasks), 10.3
(`check.acceptance` also judges the work item), 11.3 (integration failures are placed by bisect) and section 5
(migration `0003`); adds a seed role.

## Problem

Section 6 maps PDCA onto both levels, but the work item's **Check** is thin. In `accepting` the integrate job runs
the project's command checks on the merged branch and, if they pass, marks the PR ready. Nobody checks the merged
change against what the issue asked:

- Each task's criteria are judged on that task's own report. Nobody runs the finished change end to end, so work
  that passes every task can still miss the issue: two halves that do not fit, or a step nobody owned.
- When the full checks fail, the item escalates and waits for a person (0004), even when one task's merge broke
  the build. 0022 left this path out of automatic recovery.
- A read-only task (the reviewer) that finds a problem it cannot place is reworked by R9, which cannot help
  because it may not change files.

## The work item's PDCA after this change

| Phase | State | What happens |
| --- | --- | --- |
| Plan | `triaging` → `planning` | Triage, then the supervisor's plan (unchanged) |
| Do | `in_progress` | Tasks run their own PDCA cycles (unchanged, plus 0028) |
| **Check** | `accepting` | 1. full command checks on the integration branch; 2. **the checker** runs the merged change against the issue; 3. Jev judges each item-level criterion on the checker's report |
| **Act** | `accepting` → next | Rules **C1–C4**: PR ready, reopen the owners, replan, or escalate |

## Design

### 1. The checker role (seed)

`config/roles/checker/role.yaml` and `prompt.md`:

- **Setup:** group `worker`, harness `claude_code`, workspace `worktree`, output `work_report`, skills
  `test-evidence` and `smoke-tests`.
- **Permissions:** it may read everything and run the project's runtime and check commands (0014, 0023). `Edit`
  and `Write` are denied.
- **Prompt:** build and run the change as a user would, prove or disprove each criterion with evidence, and report
  every problem in `findings` with the file it is in.
- **Rollout:** `seedRoles` adds it to existing installs on their next boot.

The checker is not a plan task. It runs in a throwaway worktree of the integration head: `ws.checkerWorktree`,
a detached worktree reset and cleaned before each run. Nothing it changes is kept. Its run is a `runs` row with
`kind = checker`, no task, and `cycle` = the Check round (one more than the C2 and C3 decisions so far). The
`checker` job (`apps/orchestrator/src/jobs/checker.ts`) runs it; the `checker.run` effect queues it.

### 2. Item-level criteria

The checker is judged on:

- every task's acceptance criteria, as `<task key>/<id>` (for example `be/AC1`);
- `ISSUE`: "The merged change does what the issue asks, end to end".

`itemCriteria` in `packages/engine/src/check.ts` builds the list.

Its prompt includes:

- the issue (fenced, as always);
- the plan summary, and each task's goal and accepted report summary;
- the project's check commands;
- on a later round, a `## Recheck` section: what it reported last round and each owner's fix summary.

A later round resumes the checker's previous session, found from the item's latest checker run, so it remembers
what it found.

`check.acceptance` (10.3) judges each item-level criterion on the checker's report, as it does for a task. The
answers are stored with no `task_id`. `AcceptanceInput.task` is now a subject (`id` may be null, `key` is
`<item key>/check`). The state carries the merged branch's diff stat against the default branch, so a later round
is not answered from the cache when the work changed. `report_consistent` is asked too; it fails the check only
below the supervisor threshold, since the checker claims nothing about it.

### 3. Placing a failed check: bisect over the task merges

When a required command check fails on the merged branch (the integrate job's full checks, or a check the
checker's report shows failing), code finds the merge that broke it instead of asking a model:

1. **Rule out flakiness.** Run the check once more. If it passes now, it was flaky: noted, not routed.
2. **Rule out a broken base.** Run it at the integration branch's base. If it fails there too, the default branch
   was already broken. That isn't the factory's work, so the failure stays unrouted.
3. **Find the merge.** Otherwise, binary-search the first-parent merge commits (`factory: merge <key> …`) for the
   first one where the check fails. That merge's task is the owner.

The result is a finding routed to that task (by key, not by file):

- `file`: `check:<name>`
- `detail`: the check's summary and log tail
- `severity`: `major`

A search costs about log2(merges) + 2 runs of the check, each in a throwaway worktree (`ws.probeWorktree`). The
merges come from `ws.taskMerges` (`git log --first-parent --merges` since `ws.integrationBase`), and the task key from
the subject `factory: merge <key> for <item>`. A failure bisect places on a commit that is not a task merge is
stored unrouted. Checks that are not commands (`forbidden_paths`) cannot be run at another commit; they count as
unplaced. Bisect runs only from the integrate job's full checks; a failing check in the checker's report is a
finding like any other and is routed by file.

### 4. Rules C1–C4: the work item's Act (first match wins)

| Rule | Condition | Action |
| --- | --- | --- |
| C1 | Full checks ok, checker report `done`, every item-level answer ≥ auto, no blocker or major finding | **pass**: the PR is marked ready (0024 auto-merge as before) |
| C2 | A blocker or major finding, or a failed check, is routed to an owner (by file as in 0028, or by bisect), and reopens are left | **reopen**: each owner is reopened with its findings; the item goes back to `in_progress` |
| C3 | Something failed or an answer is below the supervisor threshold, nothing could be routed, and reopens are left | **replan**: the item goes to `replanning`, with the checker's findings, unmet criteria and failed checks as the note |
| C4 | Anything else: no reopens left, a broken default branch, or the checker run crashed twice | **escalate**, with the reason (0004's path, now with a clear cause) |

Two more details:

- **Uncertain answers.** Answers between the supervisor and auto thresholds, with nothing failed and the checker
  reporting the criterion met, pass under C1. The PR body lists them under "Judged uncertain", and auto-merge
  does not merge that PR, so a person looks first.
- **Crashes.** A crashed or invalid checker run is retried once (**C0**, `check.retry`, a fresh session), as R2
  and R3 do for tasks. A second failure in the same round is C4.
- **Budget.** A work item whose budget (or the project's daily cap) is used up before the checker runs is C4.
- **Flaky checks.** A failed check that passes when run again counts as passing. If every failed check was flaky,
  the item goes on to the checker.

`decideItemCheck` in `packages/engine/src/check.ts` is the pure function. Each outcome writes a `decisions` row
with no `task_id`: C0 `retry`, C1 `accept`, C2 `recheck`, C3 `replan`, C4 `escalate`. For C2, C3 and C4 the reason
becomes the work item's comment. When C2 does not apply, that round's routed findings are marked unrouted.

### 5. Work item transitions (section 6.1)

| From | Event | To | Effects |
| --- | --- | --- | --- |
| accepting | `integration.passed`, `check.retry` (C0) | accepting | `checker.run` |
| accepting | `pr.ready` (C1, as before) | awaiting_approval | as before |
| accepting | `check.reopen` (C2) | in_progress | `check` comment; status sync. The owners get `findings.reopen` (0028) in the same transaction |
| accepting | `check.replan` (C3) | replanning | `check` comment; supervisor `replan` with the note; status sync |
| accepting | `integration.failed` (C4) | escalated | as before (0004): attention item; comment with the cause |

There is no separate `check.passed` or `check.failed` event: C1 marks the PR ready (`markReady` in
`apps/orchestrator/src/jobs/pr.ts`, shared with the integrate job) and C4 reuses `integration.failed`.

When the reopened owners are accepted again, the item settles into `accepting` as usual, and the Check phase runs
again from step 1.

### 6. F2 for read-only tasks (section 6.3)

> **F2**, after F1: a task with no allowed paths (the reviewer) found a problem that nothing could place, and
> reopens are left → **replan**, with its findings as the note.

This replaces R9 reworking a reviewer, which cannot change files.

### 7. Limits, schema and configuration

- **Limits:** F1, F2, C2 and C3 all count toward `policies.max_reopens` (default 3), so one budget bounds every
  loop that findings start.
- **Migration `0003`:** `run_kind` gains `checker`, and `findings.task_id` becomes nullable (a checker finding
  has no reporting task). The owner's prompt names the checker as the reporter.
- **Configuration:** `policies.checker` (default **true**) turns the checker on, and with it bisect. With it off,
  passing checks mark the PR ready and failing ones escalate, as before. Items of kind `question` and `idea` skip
  it, because they have no PR. The fake e2e fixtures turn it off so existing scenarios stay as they are; the new
  scenarios turn it on.
- **Auto-merge:** a PR with criteria judged uncertain is not merged without a person (0024).
- **Console:** a finding with no reporting task shows `checker` as the reporter.

## Tests

- **Unit:**
  - C1–C4 as a pure function (`decideItemCheck`), including uncertain answers;
  - bisect on a scripted git history: the first bad merge, a broken base, a flaky check;
  - F2's position and condition;
  - the new work item transitions;
  - item-level criteria and the checker prompt.
- **Fake e2e:**
  - (a) the checker finds the issue half done and reports a finding in `src/greet.js`; the backend task is
    reopened in its own session, and the checker passes on recheck, resuming its own session;
  - (b) two tasks pass alone but the merged tests fail; bisect places it on the second merge, that task is
    reopened, and the next Check passes (a bug plan, so the two developers can run side by side);
  - (c) an unmet criterion nobody owns leads to C3; the replan adds a documentation task;
  - (d) a check that already fails on the default branch escalates and says so;
  - (e) a reviewer finding on a file no task owns leads to F2.

All in `e2e/fake/checker.test.ts`; the unit tests are `packages/engine/test/check.test.ts`, the F2 rows in
`act.test.ts`, the transition rows in `machines.test.ts` and `apps/orchestrator/test/bisect.test.ts`.

## Not in this part

The supervisor's `Mode: route` for findings code cannot place, and the lead journal (part 3). Detecting loops
that make no progress (part 4).
