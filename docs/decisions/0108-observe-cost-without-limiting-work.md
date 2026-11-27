# 0108 - Observe cost without limiting work

Date: 2026-11-26.
Scope: H00 in the [harness evolution implementation plan](../plans/2026-11-26-harness-evolution/implementation-plan.md).

## Decision

Monetary budgets, accumulated spend, missing prices and missing usage are observations only.
They never admit, refuse, pause, escalate, cancel or terminate Factory work.
This replaces the cost-control portions of [0030](0030-run-cost-and-budget-limits.md), [0063](0063-cost-is-the-only-limit.md), [0064](0064-agent-quota-per-task-and-unlimited-limits.md) and the run-budget stop in [0088](0088-bound-report-repair.md).
It also replaces the cost ceiling described in [0107](0107-published-review-resources.md).
The quality, scope, authorization, accounting and evidence rules in those decisions continue to apply.

Keep the existing project, role and work-item fields, including numeric values, zero, null and the legacy `unlimited` spelling.
Keep historical run, judgment and spend records.
No schema rewrite or destructive data migration is needed.
The existing numeric defaults are reference values, with no hidden cost limit behind them.
The legacy `/factory budget` command adjusts the issue's reference in either direction and records `budget.reference_changed` without starting work.

Remove daily scheduling gates, work-item and role quotas, the planning estimate ratio, and monetary report or repair admission.
Factory never generates `--max-budget-usd` for either harness or a continuation.
Retire R1, R15 and R2I as execution rules, including the assumption that zero cost proves lack of progress.
Legacy internal budget errors recover through the normal retry and evidence paths.
An actual CLI `error_max_budget_usd` response is stored as `provider_budget_exceeded`, an external environment refusal requiring correction at its source.
It must not ask the user to increase a Factory reference.

Invocation timeouts remain recoverable process-fault boundaries.
They preserve the work and evidence for retry rather than declaring a goal exhausted.
Worker retries use the existing progress and supervisor recovery machinery even when the failed attempt has no usage receipt.
A recorded dead-process interruption (`orchestrator_restart` or `run_lost`) is not itself evidence that an execution strategy failed to make progress.
Such interruptions retry the preserved context through R2 without opening an NP/NP2 investigation solely from the interrupted attempt.
Repeated rejected plans are diagnosed by the rejected plan and concrete errors, rather than their prices.
Repeated owner findings are compared as evidence so a zero-price review does not create an endless reopen loop.
Supervisor recoveries pass through the existing NP/NP2 evidence checks as well.
Current supervisor instructions and denied-tool feedback reach child execution steps, so recovery can change the next attempt.
Distinct successful investigations can continue at zero price, while a repeated request still receives feedback.
User stops, pauses, held calls, provider usage limits, required checks and invalid-report handling remain independent of these observations.

Runs carry `cost_known: false` when a receipt or the required pricing is unavailable.
Known zero prices remain distinguishable from unknown prices.
An incomplete receipt preserves the known subtotal and its incomplete marker.
Console cost fields and operating guidance describe references, and run detail identifies unknown or partial accounting.
This is the minimum visibility needed by H00; complete per-project pricing and session-accounting evolution remains H10.

## Recovery

At worker startup, inspect the latest recorded escalation and its current active tasks in a transaction holding the work-item lock.
Automatically restore only recognized internal cost stops with compatible run evidence.
Planning returns to its recorded planning phase, task escalations re-enter Act on their existing runs, and checker cost stops return to checking the existing integrated candidate.
Accepted tasks remain accepted.
An absent or different run cycle starts a fresh attempt instead of redeciding an older report.
The transition, queued work, source event identifier and `budget.recovered` event commit together.
Concurrent recovery workers cannot restore the same item twice.

A pause, stop, held call, invalid report, incompatible failure, human decision or absent provenance prevents automatic recovery.
Mixed causes remain for an explicit retry or replan with the saved evidence.
A recognized cost escalation with incompatible evidence produces one `budget.recovery_required` attention message describing that decision, rather than asking to increase a reference.
Recovery grants no permission and never approves a tool call or report.

## Verification and release

Use isolated PostgreSQL databases, temporary Git remotes, the real service and queue, and fake CLI processes for repeatable behavioral verification.
Cover cost references below invocation cost, a second issue after the day's reference is exceeded, planning effort above the old ratio, investigation, worker correction, checker, both harness argv, missing prices, provider failures, user commands and concurrent recovery.
Verify the browser and installed npm package separately.
Record actual test results and any remaining real-model evidence in [progress](../progress.md).
Fake success establishes control-flow correctness and does not establish real-model convergence or a cost improvement.

Rollback must preserve observation-only semantics and stored data.
An old binary reinstates cost limits and therefore requires an explicit operational decision rather than a transparent downgrade.
