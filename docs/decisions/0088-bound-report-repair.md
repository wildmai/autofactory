# 0088 - Preserve evidence and stop on exhausted report repair or run budget

Status: accepted. Amends 0063 and the R2/R3 rules in `plan.md`.

GH #21 produced committed acceptance evidence but repeatedly restarted the work after an invalid JSON report.
The worker's budget exhaustion was treated as a crash and started another attempt on the remaining cents.
Planning also allowed optional work and host-wide cleanup criteria onto the delivery path.

1. Keep the PostgreSQL ledger, task state machine, harness adapters, and tracker outbox as the execution boundaries.
2. Validate the report in the harness and use one short, same-session correction based on its existing evidence.
   Restrict the correction's tools and pass only the remaining CLI budget to the correction.
   Retain the last available report candidate when correction fails.
3. Escalate an exhausted correction or a CLI run-budget stop directly so the ledger and worktree remain available for review.
   The ordinary crash and usage-limit paths retain their existing semantics.
4. Stop automatic planning, supervisor recovery and final checking when schema correction or the CLI run budget is exhausted.
   Request only the checks and task-owned resource cleanup needed for the issue's stated outcome.
5. Include the process exit, timeout or signal when GitHub CLI reports an error with an empty diagnostic.

Verify report repair and the state-machine branches with fake harnesses and validate the installed package through a fresh, scoped GitHub issue.

The first live issue reached escalation after an initial text JSON reply and one invalid correction in the same Claude session.
The provider emitted no structured output in either turn, and the correction lacked the schema's exact task field names.
Put the response schema in the Claude prompt and in each bounded correction alongside the CLI schema flag.
Use lower reasoning effort for XS, low-risk questions and plan one analyst task whose read-only report is the answer.
Enforce read-only question runs and check their changes through the existing path check.
