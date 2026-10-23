# 0010 — Local-first: your own CLI login and config, local worktree or Docker sandbox

Status: accepted. Supersedes the container authentication and default network in 0009.

## Out of the box

The factory needs no model API key. Claude Code and Codex CLI run with the login and configuration already on
the host:

- Claude Code reads `~/.claude/settings.json`, its login (`~/.claude/.credentials.json`) and `~/.claude.json`
  itself (HOME is passed; `CLAUDE_CONFIG_DIR` is honored). The per-run `--settings` file only adds the secret-file
  read denies, and Claude merges it with the user settings.
- Codex runs with a per-run `CODEX_HOME` (section 8.2) whose `config.toml` starts from the operator's
  `$CODEX_HOME/config.toml` or `~/.codex/config.toml` — model, provider, base URL, profiles, auth method — with
  the factory's safety settings layered on top: the role's sandbox, `approval_policy = "never"`, no network in
  `workspace-write`, and only the role's MCP servers (the operator's own MCP servers are dropped: tools belong to
  the role). `auth.json` is linked as before. A broken `config.toml` fails the run with the file named.
- Codex sessions live in one shared `FACTORY_HOME/codex/sessions` (linked into every run's home), so a rework
  cycle's `codex exec resume` finds the session an earlier run started. Before, each run's fresh home lost it.

The CLIs see an allowlist of the orchestrator's environment: process basics, proxies and CA bundles,
`ANTHROPIC_*`, `CLAUDE_CODE_*`, `OPENAI_*`, `AZURE_OPENAI_*`, `CODEX_*` (not `CODEX_HOME`), cloud region/profile
names, and every variable a Codex provider names with `env_key`. The factory's own secrets (`FACTORY_*`,
`DATABASE_URL`, `JEV_*`, tracker tokens) match none of these and never reach an agent.

## Sandbox: local worktree (default) or Docker

Projects choose `sandbox.mode` in Settings: `local` (default) runs each worker in its own git worktree on the
host, as the operator; `docker` runs the same CLIs in the runner image. A role with `workspace: container` uses the
container even in local mode. Supervisor, Jev fallback and retro runs are read-only and stay local.

In Docker the host's files are not visible, so each run gets copies inside its (mounted) run directory: Claude's
`settings.json`, `CLAUDE.md`, `.claude.json` and login under `CLAUDE_CONFIG_DIR`, and Codex's `auth.json` in its
`CODEX_HOME`. OAuth refresh tokens rotate, so a login the CLI refreshed inside the container is written back to
the host file, unless the host's file changed meanwhile (a newer login wins). The copies are deleted after the run.

`pnpm runner:build` builds `factory-runner:local` with the CLI versions installed on the host. The default network
is `bridge` so Docker works without extra setup; `factory-egress` with the allowlist proxy
(`docker compose --profile runner up -d`, `sandbox.proxy: http://egress:3128`) is the locked-down choice for public
repositories. Verification adds a Sandbox check (runtime running, image present) with the fix to apply.
