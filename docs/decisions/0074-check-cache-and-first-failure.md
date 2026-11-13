# 0074 — Checks: cached by tree, and stopped at the first required failure

Status: accepted. Changes section 11.2 (deterministic checks) and adds the `check_cache` table to section 5.

## Problem

The same command ran on the same files several times: the checks job ran it on a task's commit, the integration job
ran it again on the merged branch (for a one-task plan, or tasks touching separate files, the very same tree), and
bisect probed commits whose trees had been checked already. And when `build` failed, `typecheck`, `lint` and `test`
still ran on code that could not build, each for minutes, to report failures nobody would read.

## Decision

- **Cache by tree.** A command check that passes on a clean checkout (no uncommitted or untracked files) is stored
  in `check_cache` under (project, `HEAD^{tree}`, command). The next run of that command on that tree in that project
  takes the pass from the cache instead of running (`passed (cached: the same files passed before)`, detail
  `cached: true`). Only passes are stored: a failure may be the host's (a network, a flaky test) and is always run
  again. A dirty checkout is never cached or served. Entries go after 14 days (nightly cleanup).
- A custom check whose result depends on where it runs (a CI-only check that exits 0 in task worktrees) sets
  `cache: false` and always runs.
- **Stop at the first required failure.** Command checks run in order (build, typecheck, lint, test, custom); after
  a required one fails, the rest are not run and are stored as `not run: <name> failed first` with `required: false`
  and `skipped: true`. They never count as failures: Act, rework feedback, the failure class and the no-progress
  mark all skip them. A bug's reproduce task makes its `test` check optional before the run, so its expected failure
  does not stop the checks after it.
- **Checks get a filtered environment** (docs/decisions/0077): the same variables an agent gets (process basics,
  the project's `env_passthrough`), not the orchestrator's whole environment, which held the factory's own secrets
  under `pnpm dev`.

## Consequences

- An ignored file the build depends on (`node_modules`) is not part of the tree; a pass is reused for the same
  sources even if dependencies were reinstalled in between.
- Tests: checks (cache hit, dirty tree, stop at first failure, optional test), orchestrator check cache.
