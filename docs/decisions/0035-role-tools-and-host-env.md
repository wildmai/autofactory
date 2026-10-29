# 0035 — Every role's tool rules apply, the supervisor reads GitHub with `gh`, and projects name host variables

Status: accepted. Changes section 8.1 (control roles keep their configured rules, not only `Read,Grep,Glob`),
section 9 (the seed `supervisor` role; `config/` updates roles nobody edited) and section 16
(`harnesses.env_passthrough`). Found on a Windows host running wildcode: `gh` was logged in and the network was up,
yet a supervisor run spent four of its ten minutes on WebFetch calls to the GitHub API.

## Problem

1. **The supervisor could not run `gh`.** Its seed role denied `Bash`, and `buildClaudeArgv` replaced the allow list
   of every control role with `Read,Grep,Glob`, whatever the role said. The Agent roles screen let an operator
   add rules to the supervisor, and they were silently dropped. The environment was not the cause: `gh` keeps its
   Windows login in Credential Manager and its config under `%APPDATA%`, both reachable since 0032.
2. **WebFetch is a poor GitHub client.** It returns a model's summary of the page, not the data. The run fetched
   repository metadata in parallel batches, found the answers "swapped", and fetched everything again with extra
   fields to tell them apart.
3. **Only built-in names reach agents.** `passthroughEnv` passes process basics and model-provider settings. A
   login held in `GH_TOKEN`, or any variable a project's tools need (`NPM_TOKEN`, a registry mirror), was dropped,
   and there was no way to add one.
4. **Seed roles never change after first boot.** `seedRoles` writes v1 once, so a new seed rule or prompt line
   reaches only new installs.

## Decision

1. **Control roles keep their rules.** A control run (the supervisor, and any role run read-only outside a task)
   allows `Read,Grep,Glob` plus every rule in the role's `tools.allow` except write tools (`Edit`, `Write`,
   `MultiEdit`, `NotebookEdit`, with or without a path), and always denies those write tools on top of the role's
   deny list and plan mode. Bash rules, WebSearch, WebFetch and MCP tools are the operator's to allow, from
   `role.yaml` or the Agent roles screen. Checked with Claude Code 2.1.312: `claude -p --permission-mode plan` runs
   a Bash command an allow rule names and refuses one it does not. A worker role run read-only outside its
   worktree (an analyst clarify run) still gets only the read tools: its rules were written for a worktree.
2. **The seed supervisor reads GitHub with `gh`.** It allows `gh repo view|list`, `gh search`, `gh issue view|list`,
   `gh pr view|list|diff|checks`, `gh release view|list` and `gh run view|list`, and no longer denies `Bash`. Not
   `gh api`: `-X POST` or `-f` makes it a write, and a prefix rule cannot tell. Its prompt says to use one `gh`
   command per call with `--json` and `--jq`, and not WebFetch, for GitHub facts.
3. **The operator's `gh` login passes.** `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GH_HOST` and `GH_CONFIG_DIR` join the
   built-in list. The factory's own tracker token is `FACTORY_GITHUB_TOKEN`; it reaches only the factory's `gh`
   child, as `GH_TOKEN`, never an agent.
4. **Projects name more host variables.** `harnesses.env_passthrough` (section 16, default `[]`, edited in Settings
   under Harnesses) lists further names both CLIs see, matched without case on Windows. Names starting `FACTORY_`
   or `JEV_`, and `DATABASE_URL`, are refused by the config schema and dropped again when the run's environment is
   built. Container runs pass them with `-e` like the rest of the run's environment.
5. **`config/` updates untouched roles.** On each boot, a role whose versions were all written by the seed, whose
   latest version is current, and whose `role.yaml` or prompt differs from `config/` gets a new published version
   noted "Updated from config/". A role with any console edit or draft is left alone; the operator merges by hand.

## Risks

- A supervisor with `gh` reads whatever the operator's login can read, private repositories included, while it
  reads untrusted issue text. It could put that in its output, which the factory posts. WebFetch already gave it a
  way out to the network; only reads are allowed, never writes.
- `GH_TOKEN` in the operator's shell may be the same token as `FACTORY_GITHUB_TOKEN`. Agents then hold the tracker
  token; with a keyring login they already held the operator's. Use a separate, read-scoped token for `gh` on hosts
  where that matters.
