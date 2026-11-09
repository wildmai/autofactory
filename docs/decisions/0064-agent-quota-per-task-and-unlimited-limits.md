# 0064 — An agent's quota is per task, at least $20; every cost limit can be unlimited

Status: accepted. Changes 0030 (the role's `max_cost_usd` capped one run), section 9 (role budgets), section 16
(`budgets`) and section 5 (`work_items.budget_usd` may be null). Builds on 0063 (cost is the only limit on the loops).

## Problem

After 0063 cost is what ends the work, so the cost limits have to say what people mean. The role's
`budget.max_cost_usd` capped a single run (0030), with seed values from $0.30 to $5: a task that needed several
rounds was never limited by its agent's quota at all, only by the work item's budget, and a single large run was cut
short by a cap meant for a whole task. And no limit could be switched off: a person who wants the factory to keep
going had to type a large number.

## Decision

There are two kinds of cost limit, set in different places.

**The agent's quota (per role, `budget.max_cost_usd`).** What one agent may spend on one task, across all its runs,
cycles, retries and reopens. Default and seed value: $20 for every role. A role that does not work on tasks counts
per work item: the supervisor (plan, decide, recover) and the checker on one issue. A run with no work item (the
liaison answering in the project conversation) counts that run alone.

- Before a task run, the factory adds up what this role's runs on this task cost. When the quota is used up the run
  does not start, and Act escalates with R1, which waits for a person: raise the role's quota (or make it unlimited)
  and publish, then `/factory retry`. A role change applies to running tasks, as 0030's limits did.
- When the agent's last run on a task crosses the quota but its work passes, the task is still accepted. The quota
  only stops the next round: any retry, rework, recheck or replan that Act would start becomes R1.
- The run's own cap (`--max-budget-usd`) is what is left of the quota, the work item's budget and the day's cap,
  whichever is least, as 0030 computed it with the role's cap.
- For the checker, a used-up quota is C4. For the supervisor, it stops planning (`budget.exceeded`).

**The totals (`budgets` in factory.yaml, Settings → Budgets).** They are not set per agent; they count every agent
together: `per_work_item_usd` (all agents on one issue; `/factory budget <usd>` changes it for one issue) and
`daily_usd` (all issues in the project, per day). Their defaults rise from $15 and $60 to $40 (two agents' full
quotas) and $150 (a few issues a day), so the default issue budget no longer runs out before a single agent's
quota.

**Unlimited.** Every one of these limits accepts `unlimited` (or `null`) instead of a number: the role's
`max_cost_usd`, `budgets.per_work_item_usd` and `budgets.daily_usd`. The console shows an Unlimited switch next to
each. An unlimited per-issue budget is stored as a null `work_items.budget_usd`; `/factory budget unlimited` sets it
for one issue. A run whose every limit is unlimited is passed no `--max-budget-usd`.

A `max_cost_usd: 0` in an older role.yaml or stored version meant "no cap of its own" (0030) and is read as
unlimited.

## Consequences

- With the shipped defaults one agent can use its whole $20 on a task and the issue still has $20 for the rest.
  Projects that set `budgets` explicitly keep their values; raise `per_work_item_usd` there to let agents use their
  quota.
- With every limit unlimited, nothing ends a loop that spends money except a person (`/factory stop`, pause) or the
  work being done. A round that spends nothing still stops (R15, 0063), and runs still have their time limit.
