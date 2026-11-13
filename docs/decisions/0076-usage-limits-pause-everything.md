# 0076 — A usage limit pauses every run on that harness

Status: accepted. Extends decision 0019 (R2L) and 0055 (the checker waits).

## Problem

When a harness account hit its usage limit, only new task runs (the scheduler) and the checker waited for the reset.
The supervisor (plan, replan, decide, recover, triage, learn), the analyst's clarify run, investigations, Jev
fallbacks and conversations still started runs, which failed at once and spent nothing. A planning run that spent
nothing ends planning for good (0063: "the budget cannot stop another"), so a limit hit while planning escalated the
item to a person; a decide run that failed escalated the task. The limit lived in memory, so a restart forgot it.

## Decision

- **No run starts on a limited harness.** Every role run outside a task (runRole), investigation and checker run
  checks the limit first and throws `UsageLimited` instead of starting. A run that ends by hitting the limit records
  itself as before, then throws `UsageLimited` too, so its caller never reads it as a failure.
- **The job waits.** The queue wrapper catches `UsageLimited` and sends the same job again to start at the reset
  (singleton key per reset time). Nothing is escalated, retried or marked failed. Task runs keep R2L.
- **Persisted.** The reset time is stored in `harness_limits` and read on start.

## Consequences

- A job that waits does its work again from the top when it runs: its checks are idempotent (findings by run,
  judgments by state hash). The failure-class streak of a task may count one class twice.
- Tests: orchestrator usage-limit (every kind of run waits, the job is re-sent at the reset, the limit survives a
  restart).
