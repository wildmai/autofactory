# 0019 — An agent's usage limit is a wait, not a crash

Status: accepted (live run on 189-sketch/wildcode GH #48)

## Problem

Claude Code runs on the operator's own subscription. When that account reaches its usage limit, the CLI prints a
`rate_limit_event` with `status: "rejected"` and the reset time, then a synthetic 429 assistant message
("You've hit your session limit · resets 2:40pm"), then a result with `is_error: true` and `subtype: "success"`.
It exits 1. The adapter reported this as `exit 1: success`, and Act rule R2 retried it straight away as a crash.
The retry hit the same limit 5 seconds later, so R2 escalated GH #48 with "The run crashed (exit 1: success)
again after a retry". The work was fine; it only needed to wait until 05:40.

## Decision

- **Harness.** The Claude adapter recognises a usage limit: a rejected `rate_limit_event`, `api_error_status: 429`
  or `api_error: "usage_limit_reached"`. It also reads `resetsAt`. When the run returns no output, the result is
  `failed` with error `usage_limit: … resets at <ISO time>` and `usageLimit: { resetsAt }`. A run that saw a 429
  but still finished with valid output counts as a success.
- **Orchestrator.** `noteUsageLimit` records the reset time per harness in memory (15 minutes when none is
  reported) and logs a warning. `harnessAvailable` is false until then, so the scheduler keeps ready tasks on that
  harness waiting. Worker runs and role runs (supervisor, analyst) both record it.
- **Act.** A new rule R2L comes before R2. A failed run whose error starts with `usage_limit` is retried, and it
  does not count as R2's once-per-cycle retry. The task goes back to `ready` and starts when the limit resets.
  R1 (budget) still comes first.

## Not changed

The limit lives in memory. After a restart, the first run on that harness hits it again, costs nothing and sets it
again. A supervisor or analyst run that hits the limit still fails the way it did before. It just isn't followed by
more runs on that harness until the reset. Codex reports limits differently and is not covered until it can be
tried live.
