# 0002 — Build environment and tooling deviations

Date: 2026-10-23.

The build host has 2 vCPUs and ~900 MB of RAM, no Docker. Choices that differ from section 4:

1. **Postgres runs natively** (PostgreSQL 16 from apt.postgresql.org, `shared_buffers=64MB`). `docker-compose.yml`
   is still provided and is the default for other machines; it also creates `factory_test`.
2. **No Turborepo.** Workspace packages export TypeScript source and one root `tsc -p tsconfig.json` typechecks
   the whole monorepo in a single process; tsx runs the orchestrator. Per-package builds would add memory and
   time without changing what ships. Revisit if packages are ever published.
3. **Biome instead of ESLint** for `pnpm lint` (one native binary, low memory); `noExplicitAny` is an error.
4. **`node:child_process` for streaming harness runs** instead of execa: the process-group kill needs the raw
   pid and exit events, which execa 10's typings hide. execa is still used for short commands.
5. **Spec location:** the spec stays at `plan.md` in the repo root (not `docs/spec.md`); the console designs
   are unpacked into `docs/design/` from `design.html`.
