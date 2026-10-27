# 0028 — Findings: a problem one task finds in another task's work reopens that task

Status: accepted. Changes sections 5 (a table, an enum value), 6.2 (task transitions), 6.3 (a rule before R4) and 12
(`work_report` gains `findings`). Migration `0002_findings`.

## Problem

Problems are handled only inside the task where they show up. When a reviewer or a tester finds a bug in work that
another task already finished, nothing sends it back to that task:

- A reviewer that returns `request_changes` on the backend code fails its own task. Act classifies the failure,
  usually as `implementation_bug`, and R9 reworks **the reviewer**. The reviewer is read-only, so it reviews the
  same code again, R6 escalates, and only the R14 recovery (0022) may replan with a new fix task.
- A tester whose new tests fail because of a backend bug fails its own task, and R9 tells the tester to fix it.
  The tester's allowed paths do not include the backend code.
- A replanned fix task starts a new agent session, so the agent that wrote the code and knows why is not the one
  that fixes it.

A tech lead would send the finding to whoever wrote the code, let them fix it with what they already know, and
have the person who found it check again.

## Design

### 1. Findings in reports (section 12)

`work_report` gains a required `findings` array with the same item shape as `review.findings`:

```json
"findings":{"type":"array","items":{"type":"object","additionalProperties":false,
  "required":["severity","file","line","title","detail","criterion_id"],
  "properties":{"severity":{"type":"string","enum":["blocker","major","minor"]},
   "file":{"type":"string"},"line":{"type":["integer","null"]},
   "title":{"type":"string"},"detail":{"type":"string"},
   "criterion_id":{"type":["string","null"]}}}}
```

It is for problems in files **outside the task's allowed paths**: work this task depends on but must not change.
The worker briefing says so: "If the work you build on is wrong, do not work around it. Report it in `findings`
with the file, what is wrong and the evidence (a failing command and its output), and finish your own part." A
problem inside the task's own paths is the task's own work and stays out of `findings`.

### 2. A `findings` table (section 5)

```sql
create type finding_status as enum ('open','routed','fixed','unrouted');
create table findings (
  id uuid primary key, work_item_id uuid not null references work_items, task_id uuid not null references tasks,
  run_id uuid references runs, cycle int not null,
  severity text not null, file text not null, line int, title text not null, detail text not null,
  criterion_id text, owner_task_id uuid references tasks, status finding_status not null default 'open',
  created_at timestamptz not null default now());
create index on findings (work_item_id, status);
```

The act job stores every finding of a run (from `work_report.findings`, or `review.findings` for a reviewer)
before it applies the Act rules.

### 3. Finding the owner (code, no model)

For each `blocker` or `major` finding, the owner is the task in the active plan that:

1. is not the reporting task, and the file is outside the reporting task's allowed paths;
2. is `accepted`;
3. has an `allowed_paths` glob that matches the file; when several do, the one whose accepted report lists the
   file in `files_changed`.

Exactly one candidate is the owner (`status = routed`). None, or several that cannot be told apart, means
`status = unrouted`. `minor` findings are stored and not acted on.

Choosing between owners when code cannot (a contract problem, a file nobody owns) is the supervisor's
`Mode: route` in part 3. Until then an unrouted finding leaves the reporting task to the Act rules as today.

### 4. Rule F1, before R4 (section 6.3)

After R1–R3 (budget, crashes and invalid output come first) and before R4:

> **F1** — The run succeeded and at least one finding is routed, and the work item's reopen limit is not used up
> → **recheck**: every owner is reopened, and the reporting task waits for them.

`act_action` gains `recheck`. The decision's reason names the owners and the findings, for example
`Review found 2 problems in be (src/greet.js): …; reopening be, then reviewing again.` It is reused in the tracker
comment as usual.

### 5. Task transitions (section 6.2)

| From | Event | To | Effects |
| --- | --- | --- | --- |
| deciding | Act → recheck | pending | `cycle + 1`, `max_cycles + 1`; owner keys added to `depends_on` |
| accepted | `findings.reopen` | ready | `cycle + 1`, `max_cycles + 1`; keep the session; reopen the sub-issue; comment |
| ready | `deps.reopened` | pending | a dependency was reopened before this task started |

- **The owner** resumes its own session in its own worktree. Its next prompt has a `## Findings from <key>
  (<role>)` section with each finding's file, line, title and detail, plus the reporter's failed check summaries
  and log tails (for a tester, the failing test). Rework does not count against the owner's cycles, because its
  earlier work was accepted: `max_cycles` grows by one with the reopen.
- **The reporter** goes back to `pending` and becomes `ready` when every owner is accepted again
  (`promoteReady`, unchanged). It then resumes its own session with `## Recheck`: the findings it reported and
  the fixes merged since (each owner's latest report summary). A reviewer reviews again; a tester runs its tests
  again. `max_cycles` grows by one, because the reporter's own work did not fail.
- **Other dependents** of the owner that are `ready` go back to `pending` (`deps.reopened`) and start after the
  fix. Running ones finish against the old code; the reporter's recheck and the full checks on the integration
  branch cover them.
- The work item stays `in_progress`: `workitem.settle` already requires every task to be `accepted`.

### 6. Branches (section 11.3)

A task that was accepted has its branch merged into the integration branch, which has moved on since. Before the
run of a reopened owner or a rechecking reporter, the harness job brings the task branch up to the integration
head: a fast-forward when the task branch is an ancestor (always true for a reopened owner), else a merge. A
conflict is aborted and logged; the run goes ahead, and the merge on accept turns the conflict into rework with the
conflicting files, as in 11.3. The fix is then merged with `--no-ff` like any accepted task. Because the owner's worktree now holds the whole integration branch, its `test` check runs every
test merged so far, including the tests later tasks added.

### 7. Limits

- `policies.max_reopens` (default 3): F1 decisions per work item. When it is used up, F1 no longer matches and the
  reporting task falls through to the Act rules as today, which escalate to the R14 recovery (0022). The run's
  findings that were routed but not sent back become `unrouted`.
- A reopened owner is still bounded by its rework rules (R9 needs cycles left) and by the budget (R1).
- A finding that comes back after its owner was reopened for it is routed again and counts again; the limit
  ends a loop that makes no progress. Detecting "no progress" sooner is part 4.

### 8. Tracker and console

- The F1 reason is the reporting task's Act phase comment (on its sub-issue when there is one). The owner's
  sub-issue is reopened (`issue.reopen`), the plan checklist unticks it until it is accepted again, and its close
  is queued again per cycle.
- `GET /api/work-items/:id` returns the work item's findings. The run detail screen lists, under the selected
  task's PDCA cycles, the findings it reported and the ones sent back to it. `minor` findings are listed in the PR
  body under "Known minor findings".

## Tests

Implemented in `packages/engine/test/{machines,act,findings,briefing,engine}.test.ts`,
`packages/contracts/test/contracts.test.ts`, `packages/trackers/test/trackers.test.ts` and
`e2e/fake/findings.test.ts`:

- **Unit, engine:** the three task transitions; F1's position (after R3, before R4, not when the limit is used
  up); routing (one owner, several matching globs resolved by `files_changed`, none, the reporter's own file).
- **Unit, contracts:** `work_report` with and without findings; strict mode still holds.
- **Fake e2e, review:** the reviewer returns `request_changes` with a `major` finding in `src/greet.js`. `be` is
  reopened and resumes its session (same session id, cycle 2), `rv` rechecks and approves, the item reaches
  `awaiting_approval`, and the integration branch has the fix.
- **Fake e2e, tester:** the tester reports a finding about the backend while its own test fails. `be` gets the
  finding and the failing test's log; after the fix the tester's rerun passes.
- **Fake e2e, limit:** a finding that keeps coming back stops after `max_reopens` and escalates through R14.

## Not in this part

Integration and end-to-end verification failures as findings (part 2), the supervisor's `Mode: route` and the lead
journal (part 3), and diagnosis and progress tracking (part 4).
