# 0008 — Console API additions and the Jev model check (M5)

Status: accepted (M5)

## Console API beyond section 13.1

The four screens need a few reads and writes the spec does not list. They live in
`apps/orchestrator/src/http/console-api.ts`:

- `GET /api/events?project=&work_item=&run=&type=&limit=` — recent events (with the item's `key`), used for the
  Monitor event list and to backfill a run's agent log before the stream takes over.
- `GET /api/metrics?project=&days=` — the Monitor tiles, capacity and per-role first-pass numbers.
- `GET /api/harnesses?project=` — installed version, pinned version, slots and running count per harness.
- Roles: `GET /api/roles`, `GET|POST /api/roles/:id/versions` (a POST edits the open draft in place, else creates
  one), `DELETE /api/roles/:id/versions/:v` (drafts only), `POST …/:v/publish`, `POST …/:v/test-run`,
  `GET /api/roles/:id/test-runs`, `GET /api/roles/export` (writes `config/roles`).
- `GET /api/skills`, `GET /api/mcp-servers`, `GET /api/judgments/catalog?project=`.
- The work-item list carries a `board` field (stage, who is working, cycle, live, flag) so the Monitor needs one
  request for the pipeline.

## Role test runs

"Test on sample task" queues a `role-test` job (no retries). It clones the project repository into
`FACTORY_HOME/test-runs/<id>`, runs the role version on a fixed sample task (add one README sentence on how to run
the tests) and records `role.test_run.started`, `role.test_run.log` and `role.test_run` events. Nothing is pushed
and no tracker is written; test runs are events, not `runs` rows, so they never count toward metrics or budgets.

## Serving the console

The orchestrator serves `apps/console/dist` (or `FACTORY_CONSOLE_DIR`) with an SPA fallback for non-API paths, so
production is one process on one port. `pnpm dev` still runs Vite on :7310 with a proxy to :7300.

## Jev: pinned versions are served but not listed

Section 10.1 says to refuse judgments at boot if the pinned model is missing from `GET /v1/models`. Against the
live API (checked 2026-10-23), `/v1/models` returns `{ models: [{ name, description, release_date }] }` and lists
only the aliases `jev-latest` and `jev-preview`. A request naming `jev-1.13.0` is answered by exactly that model,
`jev-latest` currently answers as `jev-1.14.0`, and an unknown name returns 400 `Unknown model`.

So `JevClient.models()` reads `name` (and still accepts `id`), and `JevClient.hasModel(model)` treats a model as
present when it is listed or when a one-question probe is answered with that exact model name. The pin stays
`jev-1.13.0`: thresholds are calibrated per version and the alias drifts. The boot check uses `hasModel`
(wired with the harness health checks in M6).

## Console tests

`pnpm e2e:console` runs Playwright (`playwright.config.ts`, `e2e/console/*.spec.ts`) against
`e2e/console/stack.ts`: the fake stack on :7399 serving the built console, plus a control port (:7398) the spec
uses to open an issue in the fake tracker. It resets `factory_test`, so it does not run alongside `pnpm test`.
