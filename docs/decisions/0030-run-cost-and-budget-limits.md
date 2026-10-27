# 0030 — A run's cost is its own, a run spends no more than the item has left, and published limits apply

Status: accepted. Changes section 9 (a task keeps its pinned role version, but its runs take their limits from the
current published version) and the R1 escalation text of section 6.3 (the rule itself is unchanged). Found on
wildcode GH #70, whose architect task escalated with "Budget: spent $16.04 of the $15.00 budget" while the architect
role's `max_cost_usd` was $1.50.

## Problem

1. **Resumed sessions were billed again.** Claude Code (checked on 2.1.311) restores a resumed session's cost: the
   result's `total_cost_usd` and `modelUsage` cover the whole session, earlier invocations included. Only `usage`
   covers the current invocation. The factory stored `total_cost_usd` as the run's cost, so every resume (a rework
   cycle, the adapter's repair turn, a later checker round) billed every earlier run of the session again, and the
   work item's `spent_usd` grew far faster than the money spent. Measured: five resumes of one session were billed
   $0.0172 for $0.0071 of real cost.
2. **A run could spend a whole role cap past the item's budget.** The harness job only checks `spent >= budget`
   before a run, and `--max-budget-usd` was the role's `max_cost_usd`. A run that started with $0.10 left could still
   spend its full cap. `max_cost_usd` is per run, while R1 compares the item's total (triage, plans, every run and
   judgment) with `budgets.per_work_item_usd`, so a $1.50 role cap never kept an item under $15.
3. **Published role limits did not reach running work.** A task pins `role_version` when it is created, and rework
   and retry keep it (section 9). Raising a role's budget in the console and publishing it changed nothing for the
   escalated task.
4. **`/factory retry` after a budget escalation did nothing visible.** The retried run failed its budget check at
   once and escalated again under the same step key, so no new comment appeared.

## Decision

1. The Claude adapter records the invocation's own cost. When `modelUsage` holds more tokens than `usage`, the
   session was restored, and the invocation's cost is `total_cost_usd` times its price-weighted tokens over the
   session's (input 1, 5-minute cache write 1.25, 1-hour write 2, cache read 0.1, output 5; the same ratios for
   every Claude model, so this is exact for a session on one model). A run stopped by `--max-budget-usd` reports an
   empty `usage`; then the adapter subtracts what the session had cost before: the previous turn's total for the
   repair turn, and for a resumed run the session's last `runs.usage.session_cost_usd` (the new field, the session's
   running total), or `cost_usd` for runs recorded before this change, which was that total.
2. Every run (worker, reviewer, checker, supervisor and other role runs) gets `--max-budget-usd` of the smallest of
   the role's `max_cost_usd` (0 means none), what is left of the work item's budget and what is left of the day's
   cap. Claude Code stops after the turn that crosses it, so an item ends close to its budget. Codex has no such flag.
3. A task keeps its pinned prompt, tools, skills, MCP servers and harness, but each run takes `max_minutes`,
   `max_turns` and `max_cost_usd` from the role's current published version. `max_cycles` stays as planned. Limits do
   not change what the agent is told or allowed to do, and a person who raises them after an overrun means the next
   run.
4. `/factory retry` is refused while the work item's budget is spent, or the daily cap is reached, with the way on:
   `/factory budget <usd>` (more than the current budget), then `/factory retry`. R1's escalation reason says the same.

## Not changed

- `budgets.per_work_item_usd` is still copied onto a work item when it is created. Changing it in Settings applies
  to new items; `/factory budget <usd>` raises one item's budget.
- Codex cost stays estimated from tokens (0012).
