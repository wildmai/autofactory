# 0069 — Clean up after work: temporary files, task worktrees, and a done item's workspace

Status: accepted. Changes section 11.3 (what happens after a task's merge and after an item is done) and the
"Workspace cleanup" row of section 13 (done items are tidied at once; only other settled items wait 7 days).

## Problem

A long-running factory host fills up with what finished work left behind:

1. **Temporary files.** Each run gets a scratch folder (its `TMPDIR`, docs/decisions/0023) that was never removed. On
   Windows the CLI and the project's test tools read `TEMP` and `TMP`, not `TMPDIR`, so their temporary files went to
   the operator's own temp folder instead, where nothing removed them either.
2. **Task worktrees.** A task's checkout stayed after its work was merged into the integration branch, until the item
   had been settled for 7 days. An item with five tasks kept five full checkouts (with their `node_modules`, build
   output and test artifacts) for its whole life and a week after.
3. **Done items.** After a person merged the pull request, the item's worktrees, merge and checker checkouts stayed for
   7 days, its local branches (`factory/<key>`, `factory/tasks/<key>/*`) forever, and the clone kept the default
   branch as of the last fetch. Investigation worktrees (0067) were not covered by the cleanup at all.
4. **The pull request.** A done item's work reaches people as its PR, but a PR write that failed for good (a dead
   outbox row, shown in Attention) was not looked at again when a person approved the item with `/factory approve`.

## Decision

- **A run's scratch folder goes when the run ends** (the harness, next to the secrets cleanup). Claude Code runs get
  `TEMP` and `TMP` as well as `TMPDIR` pointing at it, replacing any case variant from the operator's environment. The
  run's prompt, schema, settings and transcript stay with its record.
- **A task's worktree goes when it is accepted**, right after its merge into the integration branch. Its branch stays.
  A task reopened later (C2, F1) gets its worktree back at the same path from the integration head, which holds its
  accepted work, so a resumed session finds its directory. A folder left without its `.git` file (a removal
  interrupted by a locked file) is recreated, not reused.
- **A settled item is tidied** by a `tidy` job, queued in the transition that settles it and run in the item's
  integrate lane:
  - every run's scratch folder still there is removed;
  - a **done** item: its PR is made sure of (it exists; or its write is on the way; or a dead write is revived; or, if
    none was ever queued, it is published now; not for an answered question, and not without a GitHub binding, where
    the pushed branch is the deliverable, 0007), then every worktree of the item (tasks, merge, checker, probe,
    investigations) and its local branches are removed and the clone follows the default branch again, which now holds
    the merged work. The remote branch stays: the PR and its history point at it;
  - a **rejected, cancelled or failed** item keeps its worktrees and branches: it may be reopened (0036), and its
    branch may hold work that was never pushed. The nightly cleanup removes those worktrees after 7 days, as before.
  - `workspace.tidied` records what went (`scratch`, `worktrees`, `branches`, `pr`).
- **The nightly cleanup** tidies every done item whatever its age (items done before this change, or a tidy that
  failed), and the worktrees of other items settled over 7 days ago.
- Directory removal retries `EBUSY`/`EPERM` (Windows: a file an exited process held a moment ago); a failure is logged
  and left for the next tidy or the nightly cleanup, never failing the work.

## Consequences

- Disk use follows the work in flight, not the work of the last week.
- A done item cannot be worked again from its old checkouts; done is final (a new issue starts new work).
- Remote branches of merged PRs are not deleted by the factory; GitHub's "Automatically delete head branches"
  setting does that, and `git fetch --prune` then drops them from the clone.
