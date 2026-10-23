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
