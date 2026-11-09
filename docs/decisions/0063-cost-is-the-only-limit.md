# 0063 — Cost is the only limit on the loops

Status: accepted. Changes section 5 (`tasks.max_cycles` is dropped), section 6.2 (the merge conflict on accept),
section 6.3 (R2, R3, R6, R8, R9, R12, R13; adds R15), section 8.1 (`--max-turns`), section 9 (role budgets), section
11.1 (the plan repair turn) and section 16 (`policies`). Supersedes the count limits of 0022 (`auto_recoveries`), 0028
and 0029 (`max_reopens`, the checker's one retry) and 0060 (two replans for CI).

## Problem

Every loop had its own count: three PDCA cycles per task (the role's `max_cycles` and
`policies.max_cycles_per_task`), 80 turns per run (`max_turns`), one retry per cycle for a crash, an invalid report
and a flaky environment (R2, R3, R12), an escalation when the same failure class repeated (R6), three supervisor
recoveries per item (`auto_recoveries`), three reopens and replans from findings (`max_reopens`), one checker retry,
one plan repair, and two replans for failing CI. Each count stopped work that was still making progress and still
had money to spend, and each needed tuning per project. The budgets already bound every loop that spends: the work
item's budget, the day's cap and the cap on each run.

## Decision

No count ends the work. A loop goes round until the work is done, a person is needed, the supervisor gives up, or
the money runs out.

What stops it:

- **The work item's budget and the daily cap (R1).** They are checked before every agent run, every checker run and,
  new, every planning attempt (`budget.exceeded`). R1 waits for a person (`/factory budget <usd>`, `/factory retry`).
- **The agent's quota** (`budget.max_cost_usd`): since docs/decisions/0064, what one agent may spend on one task,
  $20 by default; each run's `--max-budget-usd` is what is left of it and of the totals. And a run's time limit
  (`budget.max_minutes` and `budgets.task_wall_clock_minutes`). Time is kept: a run that hangs spends nothing and
  would never end otherwise.
- **A round that spent nothing.** Cost cannot end a loop that costs nothing: a CLI that crashes before it starts (a
  lost login), or Codex and Jev without prices in `factory.yaml` (`pricing.codex`, `pricing.jev` default to null, so
  their runs record $0). When the last round of a loop spent nothing, it stops instead of going round again:
  - **R15** (task Act): the last decision on the task started another round (retry, rework, recheck, replan) and the
    task's runs and judgments since then cost $0. R15 escalates and waits for a person, like R1. R2L (a usage limit)
    is exempt: it waits for the reset and does not go round at once.
  - **C4** (the work item's Check phase): the last Check-phase decision was a retry, reopen or replan and the work
    item spent nothing since. C0L is exempt.
  - **Planning**: a rejected plan goes back to the supervisor with the errors as often as the budget allows; an
    attempt that spent nothing ends it (`plan.invalid`, which now always escalates).
  - **CI replans**: a replan for failing CI is made for each new head commit; when the work item spent nothing since
    the last one, the pull request is left to a person.

What changes:

| Before | Now |
| --- | --- |
| R2 crash or timeout: retry once per cycle, then escalate | retry |
| R3 invalid report: retry once, then escalate | retry |
| R6 same failure class twice: escalate | removed; the supervisor's briefing names the streak |
| R8 supervisor rework, or accept with a failed check, at the last cycle: escalate | rework |
| R9 implementation bug while `cycle < max_cycles`: rework | rework |
| R12 flaky environment: retry once per cycle | retry |
| R13 anything else, including no cycles left | anything else (an unclear or out-of-scope class) |
| merge conflict on accept at the last cycle: escalate | rework |
| R14 recovery, up to `auto_recoveries` (3) per item | every escalation that does not wait for a person |
| F1, F2, P1, C2, C3 while `max_reopens` (3) last | always |
| C0 checker retry once, then C4 | retry |
| plan rejected twice: escalate | repaired until the budget or a free attempt ends it |
| two replans for failing CI, then leave it to people | one per head commit |
| `--max-turns 80` | no turn limit |

Escalations that need a person stay as they were: R1, R15, an R8 or R14 question for the author, and a supervisor
that gives up (R14 `escalate`). R4 and R11 (an agent's questions) and R7 and R13 still escalate to the supervisor's
recovery first.

Removed settings: the role's `budget.max_cycles` and `budget.max_turns`, and `policies.max_cycles_per_task`,
`policies.escalate_on_repeated_failure`, `policies.auto_recoveries` and `policies.max_reopens`. Older `role.yaml`,
`factory.yaml` and stored role versions that still set them load as before; the keys are ignored. The
`tasks.max_cycles` column is dropped (migration 0006); a task's `cycle` still counts its rounds, shown as "cycle N".
The cycle labels `factory:cycle/N` past 5 are created when first used.

The console's role budget reads "Max minutes per run" and, since 0064, "Max spend per task (USD)". Settings no longer
shows the cycle limit or the repeated-failure toggle.

## Consequences

- A hopeless task now spends up to the work item's budget before a person hears of it, where it used to stop after
  three cycles. `budgets.per_work_item_usd` (default $15) and `budgets.daily_usd` are the knobs; set them to what an
  issue is worth.
- With Codex or Jev unpriced, every round of theirs records $0, so their loops stop after one free round (R15). Set
  `pricing.codex` and `pricing.jev` to let the budget govern them.
- Infrastructure retries are not work loops and stay as they were: tracker writes (outbox, 8 attempts with backoff),
  Jev HTTP retries, resuming a stalled item after a restart (3 times), and reminders. They spend nothing, so cost
  could not end them.
