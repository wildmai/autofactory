# 0077 — Harness slots count every run, checks get their own lanes, and the ledger is pruned

Status: accepted. Changes section 6.4 (the scheduler tick), section 11.1 (replans), section 13 (maintenance) and
adds an index to section 5.

## Problem

- **Slots.** `harnesses.<h>.slots` limited task runs only. Supervisor, checker, analyst, investigation and
  conversation runs were not counted, so a host with four slots could run far more CLI processes at once.
- **The checks queue** ran two jobs at a time for every project together: one project's 20-minute test suite held
  up every other project's checks (0060 fixed this for other queues). `/factory stop` could not end a running check.
- **Check environment.** Check commands ran with the orchestrator's whole environment, including the factory's own
  secrets under `pnpm dev`/`pnpm start` (`.env`), visible to tests an agent wrote from issue text.
- **Replans** that returned the plan being replaced were applied, and the same tasks failed the same way again.
- **The ledger** kept every `run.log` line forever and every poll's `reconcile.cursor` event (219 of them on a
  three-item database), and hot task queries filtered `events` by task and type with no index.
- **Test runs** left their temporary folders: about 4,000 `factory-home-*` folders in /tmp on the build host.

## Decision

- **Slots count every live run.** The run registry knows each run's harness; the tick counts running tasks plus
  live runs that are not task runs. Control runs are not held back (a decide must not wait behind the tasks it
  decides on); new task runs wait until the total is below the slots.
- **Checks are laned per project** (6 at once, 2 per project) and registered as killable under their task, so a stop
  or kill ends them. They get the agents' filtered environment (0074).
- **An unchanged replan** (the same tasks: keys, roles, goals, paths and criteria) after a task's round failed
  (the item entered replanning by `task.replan_requested`) is rejected with a note to change the approach; the
  second unchanged one in a row ends planning (`plan.invalid`) for a person, as a plan that spends nothing does. A
  replan a person asked for (`/factory replan`) may confirm the plan as it is.
- **Pruning.** The nightly cleanup deletes `run.log` events of items settled more than 30 days ago and all but the
  latest `reconcile.cursor` per binding, and check-cache entries older than 14 days. Index `events (task_id, type,
  id)`.
- **Tests** run under one temporary root per vitest run (globalSetup), removed at the end.

## Consequences

- Tests: pipeline tick (control runs count), checks lane and kill, supervisor job (unchanged replan), maintenance
  pruning.
