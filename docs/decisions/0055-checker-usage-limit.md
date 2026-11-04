# 0055 — A checker out of usage waits for the reset (rule C0L)

Status: accepted. Extends 0019 (agent usage limit) and 0029 (rules C0–C4).

## Problem

0019 made a task run that hits the account's usage limit wait for the reset (R2L) instead of using R2's crash retry.
The checker had no such rule. On GitHub (`wildcode-add-project`, #218, Haiku 4.5) the work was right: the hidden
tests and all 163 project checks passed. But the checker run hit the limit, C0 retried at once, the retry hit it
again, and C4 escalated with "The checker run failed again". A person had to `/factory retry` hours later for work
that only needed to wait.

## Decision

- **C0L**, before C0: a checker run that failed with `usage_limit` is retried without spending C0's one retry. The
  reason names the reset time when the harness reported one.
- The checker job checks the harness's usage limit (`usageLimitedUntil`, 0019) before it runs. While the limit
  holds, it queues itself for the reset (`startAfter`) instead of starting a run that would fail.

## Consequences

- An item can wait in `accepting` until the limit resets. A bench task's own timeout still bounds it.
