# 0033 — Each poll resumes stalled work; an issue belongs to the factory that claimed it first

Status: accepted. Extends section 6.4 (recovery runs on every poll, not only at boot), adds two rows to the
section 6.1 table (`claim.lost`, `stalled`), and adds the claim to the picked-up comment of section 7.4. Found on
wildcode GH #86: an item stayed in `planning` on a Windows host across restarts while a second factory, on Linux,
worked the same issue.

## Problem

1. **A lost job stopped an item for good.** Recovery ran only at boot. Long jobs (planning, runs, checks,
   integration, the checker) are not retried by the queue, because the Act rules decide retries. A planning job
   that threw (the network, a crashed CLI) therefore left its item in `planning`, with nothing queued, until
   someone restarted the factory.
2. **A restart did not help either.** Jobs the dead process held stayed `active` in pg-boss until they expired, up
   to 4 hours. Recovery sends each job again under the same singleton key, and an active job holding that key makes
   the send a no-op. The item waited out the expiry. The same applied to the `tick` and `reconcile` loops' jobs,
   for 15 minutes.
3. **Two factories on one repository both worked every issue.** Each factory has its own database, its run
   history, and both picked up GH #86, planned it, opened their own sub-issues and wrote to the same issue.
4. **Parallel work items collided in the shared clone.** Every item fetches, branches and adds worktrees in the
   project's one clone. Two git commands there at once fail on git's lock files (`could not lock config file`), and
   two tasks of one item could both try to create its integration branch.

## Decision

1. **Every poll resumes stalled items.** After a binding's poll, each open work item of that binding is checked.
   It must be in this factory's database, its issue must have been read as open by this poll, and its state must be
   one the factory moves itself (`received`, `triaging`, `needs_info` without questions asked yet, `planning`,
   `replanning`, `accepting`, `in_progress`). It counts as stalled when no job for it or its tasks is queued or
   running, none of its runs is live in this process, and neither it nor any of its unfinished tasks changed in the
   last 2 minutes. A stalled item continues from the step it stopped at, with the same job and singleton key a
   normal transition sends:
   - triage, the clarify run, planning or replanning (with the last planning job's note), or integration;
   - in `in_progress`, each task without a job: a `running` task fails its run with `run_lost` (R2 retries it
     once with a fresh session), a `checking` or `deciding` task gets its checks or Act job again.

   Each resume is a `work_item.resumed` event and an info log line. After 3 resumes of the same step, the item
   is escalated with the `stalled` event, before more is spent on something that keeps failing. The effects are
   the same as `budget.exceeded`: an attention item and a comment. `/factory retry` returns it to the step, and
   the count starts over.
2. **Boot fails the jobs the old process left active**, then re-sends as before. One worker process per database
   is assumed, as it always was for runs: nothing active at boot is alive.
3. **Claims.** A factory's database gets an identity on first start (a random id and the host name, kept in the
   database, so it moves with the run history). Before a new issue becomes a work item, intake reads the issue's
   comments:
   - If it holds a claim, the earliest claim decides. Another factory's claim means the issue is ignored (stored as
     an ignored inbound event and logged).
   - If it holds factory comments but no claim, a factory older than claims works it, and the issue is ignored.
   - Otherwise, the factory posts its picked-up comment at once, carrying `claim=<id> by=<host>` in its marker, and
     reads the claims back. Two factories that claim together read the same order (creation time, then comment id)
     and agree. The loser turns its comment into a one-line note that it left the issue to the other factory, and
     creates nothing.

   Only claims, and factory comments, written by the factory's own login or by someone with write access count, so
   an outsider cannot lock an issue. The picked-up comment is linked to the work item as before, so the outbox edits
   that same comment after triage and every edit keeps the claim. It is the one tracker write made inline, because
   the answer is needed before anything else happens. A work item from before claims has no recorded claim. On its
   first poll it claims its issue with a short claim comment, whatever its state. When another factory's claim is
   earlier, the item stands down with `claim.lost`: it is cancelled and its runs killed, with no comment, label or
   status written to the other factory's issue. Its tasks still close their own sub-issues, which no one else uses.
   A settled item no longer reverts factory labels on its issue, since another factory may own them now.
4. **One clone, one git command at a time.** Git commands in the shared clone run in order (an in-process lock per
   project). Commands inside a task's worktree run freely. Several items still work in parallel. The first clone is
   made once even when several items start together, and creating an integration branch that another task of the
   item just created counts as done. Scheduling across items is unchanged: harness slots are shared, oldest and
   risk-flagged items first, and each item stays under `policies.max_parallel_tasks`.

## Moving an issue between factories

There is no hand-over. Close the issue to stop it everywhere, or `/factory stop` it on the factory that has it and
open a new issue for the other one.
