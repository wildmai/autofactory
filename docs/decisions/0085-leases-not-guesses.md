# 0085 — Leases, not guesses: jobs and runs prove they are alive, so more than one worker process can share a database

Status: accepted; amended by 0086. Replaces the single-process assumption of 0033 §2 and section 6.4 (boot recovery), the stall test
of 0033 §1, and the in-process lanes of 0060 and 0079. Adds `runs.lease_until`, `runs.lease_owner`,
`runs.kill_requested_at` and the `lane_leases` table (section 5, migration 0014). Prompted by Anthropic's "Building always-on agents" (November
2026): one active worker per inbox, held by a lease it renews, so a replacement can take over when the lease lapses.
This is the phase 3 that 0059 §4 planned.

## Problem

Liveness was inferred, and only this process could be asked:

1. **Boot assumed it was alone.** Recovery failed every active job and every `running` run, then resumed every
   running task. A second worker process starting against the same database (a second host, a restart that
   overlapped, `factory start` next to `pnpm dev`) killed the first one's work.
2. **A dead process held its jobs for hours.** A job only ended at `expireInSeconds` (4 hours for runs, 15 minutes
   for the rest). If the worker died while another process (the API, or a second worker) kept polling, every item
   with a job in that process looked busy, and the stall check left it alone until the expiry.
3. **The stall check asked this process only.** "No live run" meant "none in this process's registry", and "quiet
   for 2 minutes" stood in for "nobody is working on it".
4. **Kills and lanes were local.** A `kill` job (stop, replan, supersede) aborted runs only in the process that
   picked it up. The one-liaison-per-conversation lane (0079) and the per-project lanes (checker, analyst,
   integration) were counters in memory, so two processes could each run one.

## Decision

1. **Every job holds a lease.** Every queue has `heartbeatSeconds: 60` (30 at first; 0086): pg-boss renews the job while its handler
   runs, and its supervisor fails a job whose heartbeat stops (measured on pg-boss 12.38: about a minute after the
   process is killed, with the default monitor interval). `expireInSeconds` stays as the outer bound. Queues that
   exist already are updated at start.
2. **Every run holds a lease.** A run records the process that runs it (`lease_owner`, a random id per process) and
   `lease_until`. The process renews the leases of its live runs every 10 seconds, to 45 seconds ahead. A run is live
   when its lease has not lapsed, whichever process holds it.
3. **Kills go through the database.** A `kill` job marks the matching running runs (`kill_requested_at`) and aborts
   its own; every process aborts its marked runs when it renews its leases, so a stop reaches the agent within 10
   seconds wherever it runs.
4. **Boot recovers only the dead.** Recovery fails active jobs only when their heartbeat has lapsed (or they predate
   heartbeats), fails only `running` runs whose lease has lapsed (or that have none), and resumes only tasks with no
   live run and no job. Nothing another live process holds is touched.
5. **The stall check reads leases.** An item is stalled when nothing for it or its tasks is queued or active, none of
   its runs holds a live lease in any process, and neither it nor an unfinished task changed for one lease period
   (60 seconds, from 2 minutes). A transition commits its next job in the same transaction, so the window only has
   to cover a job between being picked and its first heartbeat.
6. **Lanes hold leases too.** A lane (one liaison per conversation, 0079; a project's share of the checks, Act,
   analyst and checker queues and its merge worktree, 0060) has as many slots as its limit, as rows of
   `lane_leases`. A job takes a free slot, or one whose holder's lease lapsed, in one statement
   (`insert … on conflict do update … where lease_until < now()`), so two processes never take the same slot; its
   process renews it with its run leases and gives it back when the job ends. The in-process queue stays in front, so
   a process does not poll for slots its own jobs hold.

   pg-boss 12.38's `groupConcurrency` was tried first and rejected: it counts a group's active jobs from a snapshot,
   so concurrent fetches each see none active. Measured with `groupConcurrency: 1`, one instance with three local
   slots ran three jobs of one group at once, and two such instances ran six.

## Consequences

- Several worker processes can share one database: each picks jobs, holds leases, and recovers only what a dead one
  left. Run slots were already counted from the database (the `tick` job), except agent runs outside tasks, which each
  process still counts for itself (`controlRuns`); with one worker process, as `factory start` runs it, that is exact.
  Git commands in a project's clone are still serialized per process (0033 §4), so two worker processes working the
  same project at once can still meet git's lock files; the merge worktree is safe, as it is behind its lane.
- A killed process's work resumes within about a minute and a half (job heartbeat, then the next poll), instead of
  at the next boot or after hours.
- Tests: queue (heartbeats on every queue; a fresh and a lapsed heartbeat told apart), leases (renewal, a lapsed lease
  is not live, a kill request reaches another process's run; two processes' lanes keep a lane to its limit and give
  every slot back; a lapsed slot is taken over, a live one never), recovery (a live run and a live job of another
  process are left alone; the dead are recovered), fake e2e (a run live in another process keeps its item from being
  resumed until its lease lapses; on restart a live job is kept and a dead one failed).
