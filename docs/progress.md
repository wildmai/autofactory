# Progress

## M0 — Foundations and contract tests

Plan: monorepo scaffold, Postgres + Drizzle schema (section 5) with up/down migrations, pino + Fastify health route,
contracts package (section 12) with generated types and strict-mode checks, harness adapters for Claude Code and
Codex with the fake harness, live contract tests gated by `FACTORY_LIVE_TESTS=1`.

Status: done.

- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`: green.
- `pnpm test:live`: Claude Code contract green against 2.1.309; Codex, gh, Linear and Jev skipped (not installed /
  no credentials) — see docs/decisions/0001-harness-contracts.md.
- Findings: Claude Code rejects the `$schema` meta-URI in `--json-schema` (stripped by the adapter);
  `--max-budget-usd` added as a second cost guard.

## M1 — Walking skeleton (GitHub, one role)

Plan: GitHub binding with verification, reconcile polling, trigger policy and work item creation; the
work item and task state machines and Act rules wired through a transactional engine; one fixed plan (a single
`backend` task) run by Claude Code in a git worktree; deterministic checks; merge into `factory/<key>`; push;
PR; outbox with `comment.upsert` and `pr.upsert`; restart recovery.

Status: done in fake mode.

- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (204 tests) and `pnpm e2e:fake` green.
- `e2e/fake/m1-walking-skeleton.test.ts`: a labelled issue in the fake tracker becomes a work item, runs
  triage → plan → worktree run → checks → R5 accept → merge → integration push → PR, with exactly two comments
  (picked up, ready for review with the PR URL); an unlabelled issue is ignored. A second test stops the
  orchestrator mid-run, starts a new one, and the item finishes (R2 retry, then R5 accept).
- Live acceptance (sandbox repo) not run: no GitHub token on the build host.
- Built ahead of schedule because they are pure code: all of section 6 (both state machines, R1–R13),
  plan validation (11.1), playbooks, briefing compiler and caps. M2 wires Jev and the supervisor into them.
- Decisions: 0003 (task branches are `factory/tasks/<key>/<task>`; git cannot hold `factory/<key>/<task>`
  next to `factory/<key>`), 0004 (engine gaps).

## M2 — Triage, supervisor and PDCA

Plan: Jev client, catalog, state builders, routing, cache and supervisor fallback for `intake.triage`,
`check.acceptance` and `act.failure_class`; supervisor `plan`, `replan`, `decide` and `triage` runs with
ledger-compiled briefings (40K cap) and plan validation with one repair turn; Act rules R1–R13 driven by real
judgments; playbooks for feature, bug and question; fake Jev for tests.

Status: done in fake mode.

- `pnpm lint`, `pnpm typecheck`, `pnpm test` (228 tests) and `pnpm e2e:fake` (9 tests) green.
- `e2e/fake/m2-pdca.test.ts` (fake Jev in-process, supervisor and workers through the fake harness, reviewer on
  the Codex fake): accept on cycle 1 (R5 ×3, ready PR); rework then accept (R9 then R5); wrong plan then replan
  (R10, plan v2 replaces v1); low confidence then human (awaiting_human, `/factory type bug` refused for a
  non-writer and applied for a writer, console `stop`); supervisor-band triage into the question playbook
  (answer comment, no PR); low readiness → analyst clarify questions → reply → triage again; budget exceeded
  (R1, `factory:blocked`, escalation comment).
- Table-driven tests cover every 6.1/6.2 transition and R1–R13 (`packages/engine/test`).
- Comment and console commands (7.5, 13.2) built early for the human-routing scenario.
- Live Jev not run: no Jev key on the build host.
- Decisions: 0005 (question playbook ends with `answer.posted`; supervisor fallback when no Jev key; analyst
  clarify runs; commands in M2).
