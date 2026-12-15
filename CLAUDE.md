# Software Factory

Read MISSION.md first: the factory's purpose (unattended, self-organizing, self-evolving; 1+1>2 over a single
agent) and its principles (models decide the next step, code keeps facts and boundaries). Where plan.md's
rule-driven control flow conflicts with it, MISSION.md and docs/decisions/0130 apply.
@MISSION.md

The spec is plan.md (repo root); the console designs are docs/design/*.html (unpacked from design.html).
Sections 5 (schema), 6 (state machines and Act rules) and 12 (JSON contracts) of the spec are normative:
match names and rules exactly.

## Commands
- pnpm install / pnpm build / pnpm lint / pnpm typecheck / pnpm test
- docker compose up -d   (Postgres on 5432; or a local Postgres 16, see docs/decisions/0002)
- pnpm dev               (orchestrator :7300, console :7310)
- pnpm e2e:fake          (no network)
- pnpm e2e:console       (Playwright against the fake stack; resets factory_test)
- pnpm runner:build      (Docker sandbox image with the host's CLI versions; optional)
- pnpm factory [start|init|doctor|logs|token]   (the `factory` CLI from source; ~/.factory, embedded Postgres)
- pnpm pack:npm          (npm tarball in dist/npm: one esbuild bundle + assets, docs/decisions/0016)
- pnpm e2e:package       (installs that tarball with npm and runs it; needs the npm registry)
- FACTORY_LIVE_TESTS=1 pnpm test:live   (real CLIs, needs secrets)

## Rules
- Never import an LLM SDK or call an LLM HTTP API. Agents run only via the
  claude and codex CLIs in packages/harness. Jev is the only model over HTTP,
  in packages/jev.
- State changes only through engine.transition(), in one transaction with an
  events row and any outbox rows.
- Every external side effect is a job or an outbox row, never inline in a route.
- Untrusted issue text is fenced with a nonce in every prompt and Jev state.
- Write tests with the code. Do not skip or delete failing tests.
- When the spec is wrong, write docs/decisions/NNNN-title.md and follow it.
- After each milestone: update docs/progress.md, commit, and stop only if a
  test is red that you cannot fix.

## Layout notes
- Workspace packages export TypeScript source (`exports: ./src/index.ts`); tsx runs it, one root
  `tsc -p tsconfig.json` typechecks everything (no per-package builds).
- Tests: `vitest --project unit|live|e2e|e2e-live`. DB tests use TEST_DATABASE_URL
  (default postgres://factory:factory@127.0.0.1:5432/factory_test) and reset it.
- tools/fake-harness/{claude,codex} replay JSON scenarios named by FAKE_SCENARIO.
- apps/cli is the only release entry point: it passes config, migrations and console paths to createApp, and
  never reads cwd `.env` or an ambient DATABASE_URL (FACTORY_DATABASE_URL instead).
