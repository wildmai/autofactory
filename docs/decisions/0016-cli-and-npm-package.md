# 0016 — One-command start: the `factory` CLI, a setup wizard and an npm package

Status: accepted (2026-10-26). Adds to sections 4, 13 and 15; changes how 0002 point 2 applies to releases.

## Problem

Starting the factory took a clone, pnpm, Docker or a local Postgres, a hand-written `.env` with two generated
secrets, `pnpm build`, and a `curl POST /api/projects` before the console was useful. Logs were JSON on stdout
only. Nothing checked for `git`, `gh`, `claude` or `codex` until a run needed them.

## Decision

**CLI.** A new workspace package `apps/cli` holds the `factory` command:

- `factory` / `factory start`: loads `$FACTORY_HOME/factory.env`, creates it on first run (generated
  `FACTORY_SECRET_KEY`, `FACTORY_ADMIN_TOKEN` and Postgres password, mode 0600), runs the doctor, starts
  Postgres if no database URL is set, starts the orchestrator in `--mode=all`, imports a project file when one
  is given, prints a sign-in link and opens the browser.
- `factory init`: the same first-run setup, interactive, with an optional first project (repository, token, which
  defaults to `gh auth token`, trigger label). Non-interactive with `--yes` and flags.
- `factory doctor`: environment checks (Node, git, gh, claude, codex, docker, database, port), exit 1 when a
  required one fails.
- `factory logs [-f]`: prints or follows the log file, readable or `--json`.
- `factory token`: prints the admin token and the sign-in link.

The CLI never reads `.env` in the current directory or an ambient `DATABASE_URL`: an npm-installed tool runs in
other people's repositories, and those variables belong to them. It reads `factory.env`, `--env-file`, and
`FACTORY_*` variables (`FACTORY_DATABASE_URL` for the database). `pnpm start` and `pnpm dev` are unchanged and
still read the repository `.env`.

**Postgres.** Section 4 keeps PostgreSQL 16 as the only store. When no database URL is configured, the CLI runs
PostgreSQL 16 from the `embedded-postgres` package (real Postgres binaries, one npm package per platform) with
its data in `$FACTORY_HOME/postgres` on `127.0.0.1:7301`. A Postgres left running by a crashed CLI is reused.
Postgres refuses to run as root, so as root the doctor requires a database URL. PGlite was rejected: pg-boss and
the `pg` pool need a real server.

**Project from a file.** `factory start --config factory.yaml` (or `$FACTORY_HOME/factory.yaml`) creates the
project, or updates its settings when the file changed since the last import (the file's hash is kept in the
`project.imported` event). Tokens come from `FACTORY_GITHUB_TOKEN` and `FACTORY_LINEAR_TOKEN`. A binding is
created when the project has none for that provider, and is not replaced when one exists. The project and
binding logic moved out of the routes into `apps/orchestrator/src/projects.ts`, so the API, the CLI and the
wizard share it.

**Console.** Two screens are added to the four in section 13:

- **Setup** (`/setup`, and in place of the empty state when there are no projects): environment checks, then
  tracker and repository, then project basics (name, branch, trigger label, check commands, budgets), then
  create, bind and watch verification. It uses the existing project and binding routes.
- **Logs** (`/logs`): the orchestrator's recent log lines with level and text filters, following new lines live.

The sign-in link is `http://host:port/#token=…`. The fragment never reaches the server; the console posts it to
`/api/session` and removes it from the address bar.

**API additions** (admin-only like the rest of `/api`): `GET /api/system` (version, paths, doctor checks),
`GET /api/logs?level=&q=&limit=`, and `GET /api/logs/stream` (SSE).

**Logs.** Section 15 stays the default: pino JSON on stdout. Added: `FACTORY_LOG_FORMAT=pretty` (the CLI's
default on a terminal), `FACTORY_LOG_FILE` (JSON lines; the CLI writes `$FACTORY_HOME/logs/factory.log` by
default), and an in-memory buffer of the last 2,000 records for the Logs screen. The CLI's `--log-level`,
`--log-format` and `--log-file` set these.

**npm package.** 0002 point 2 still holds inside the repository: packages export TypeScript source and nothing
is built per package. The release is one bundle: `pnpm pack:npm` uses esbuild to bundle `apps/cli` with every
`@factory/*` workspace package into `dist/factory.js`. Third-party packages stay external and are listed as
dependencies at the versions installed in the repository. The bundle ships with `assets/config`,
`assets/drizzle` and `assets/console` (the built console). The CLI passes these paths to the orchestrator
explicitly, so nothing depends on the current directory. The package is named `autofactory`, with `factory`
and `autofactory` binaries, licensed Apache-2.0, and published publicly to npm as `autofactory` (account `charlie2022`). `pnpm e2e:package` packs it, installs the
tarball into a temporary prefix with npm, and starts it.
