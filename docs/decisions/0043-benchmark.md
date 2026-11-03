# 0043 — A benchmark runs real tasks through the whole factory with a weak model

Status: accepted. Adds `tools/bench` and `pnpm bench`; no change to sections 5, 6 or 12. Asked for by the operator:
make the factory more autonomous, measure it, and test with a weaker model (Claude Haiku 4.5) because it finds
problems sooner.

## Problem

Every fix since 0028 came from one live check on wildcode: an operator noticed a stall, a loop or a bill and
reported it. Nothing measured whether a change made the factory better or worse at finishing work on its own, and
the fake e2e scenarios script every agent answer, so they cannot show what a model does with the prompts and
briefings. A strong model hides weak briefings (0040): it recovers in a few turns where a weaker one guesses.

## Decision

1. **Tasks.** `tools/bench/tasks/<id>/task.yaml` is an issue (title, body, the kind a person would give it) on a
   starting repository, with hidden tests in `verify/` that the agents never see and a reference solution in
   `solution/`. The starting repository is a folder under `tools/bench/repos/` (`textkit`, a small library written
   for the bench) or one commit of a git repository (`repo: { git, ref }` with a full SHA, cloned once into
   `bench-results/.cache`). The `wildcode-*` tasks start from the operator's real site, `189-sketch/wildcode`.
   `setup/` overlays files on the start, to plant a bug; `starts_red: true` says the start fails its own checks, as
   a red main branch does. A task expects one of:
   - `change`: the hidden tests and the project's own checks pass on the integration branch, and the item reached
     `awaiting_approval` or `done`;
   - `answer`: a factory comment contains every `answer_contains` string, and no pull request was opened;
   - `no_change`: the report is not a bug; nothing under `source_paths` (default `src/`) changes, nothing escalates,
     the reporter is not asked.
   `must_ask: true` marks an issue too vague to build: the factory must reach `needs_info` before any worker run.
2. **The bench plays the person.** `replies` holds what the person answers when the item waits in `needs_info`,
   `awaiting_human` or `escalated`. Each reply counts as a human touch. With nothing left to say, the bench waits
   four minutes (an escalation may recover by itself, 0022) and stops.
3. **The whole factory runs.** `runTask` starts the orchestrator in-process on its own database
   (`BENCH_DATABASE_URL`, default `factory_bench`, reset per task), the fake tracker, a bare git remote and the real
   `claude` CLI. Every role runs on the chosen model (`harnesses.claude_code.model`, default `claude-haiku-4-5`),
   Codex is off (0042), and judgments go to Jev when a key is configured (`JEV_API_KEY` in the environment or
   `.env`), as in a real installation; `--no-jev` forces the supervisor fallback.
4. **Budgets are raised for the bench, not for the product.** The work item budget defaults to $20, and
   `--agent-budget-scale` (default 3) multiplies every seed role's `max_cost_usd` and `max_minutes` in a copy of
   `config/`. A run that stops at a seed cap measures the cap, not the factory.
5. **Metrics.** Per task: pass or fail with the reason, the triage kind, cost (`spent_usd`), minutes, runs by role,
   failed runs, Act decisions, escalations, human replies and factory comments. `report.md` and `results.json` go to
   `bench-results/<time>-<model>/` with the factory log and the agents' transcripts.
6. **Regressions.** `--save-baseline` stores per-task pass counts and mean cost; `tools/bench/baseline.json` is the
   committed one. A later run flags a task whose pass rate fell, or whose mean cost rose by more than half and more
   than 25 cents; `--strict` exits 1 on either. Model output varies, so `--repeat n` runs each task n times.
7. **The tasks are tested without a model.** `pnpm bench --check` checks every task: the starting repository passes
   its own checks (fails them with `starts_red`), the hidden tests fail on it and pass with the reference solution,
   which also passes the project's checks (or the hidden tests pass on the start, for `no_change`). The unit tests do
   the same for the tasks on a local repository, without the network; a fake-harness e2e test drives `runTask` end
   to end.
8. **Running it.** `pnpm bench` (every task), `--tasks wildcode-*` (a prefix), `--list`, `--repeat n`. Ctrl-C judges
   the running task on what it has, stops the factory and its agents, and writes the report.

## Consequences

- A benchmark costs real money and time (minutes per task). It is not part of `pnpm test` or `pnpm e2e:fake`.
- The bench never loads `.env` wholesale: agents see the operator's `GH_*` variables (0035), so only `JEV_API_KEY`
  is read from it (and `GH_TOKEN`, given to the git command that fetches a private starting repository, never to the
  factory or its agents).
