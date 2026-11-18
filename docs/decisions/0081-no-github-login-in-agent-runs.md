# 0081 — No GitHub login in an agent's reach: the push token leaves git config, and gh reads go through a broker

Status: accepted; amended by 0086. Restores the section 14 control "no tracker tokens in agent env", which the clone's remote URL had
broken, and replaces the `GH_TOKEN` passthrough of 0035. Prompted by Anthropic's "Building always-on agents"
(November 2026): unattended runs act with the user's access, so credentials stay outside the agent's environment, and
a proxy outside it adds them to the requests it allows.

## Problem

1. **The factory's own GitHub token was in every worktree.** The workspace cloned
   `https://x-access-token:<binding token>@github.com/<repo>.git`, so git stored the token in the clone's
   `.git/config`. Every task worktree shares that config (and a container run mounts the clone's git folder), so any
   agent could read the token that pushes branches and opens pull requests with `git remote -v`. The
   `Bash(git push:*)` deny rule is a prefix match on the command text; with the token in hand, `curl` or `git -c … push`
   wrote to the repository regardless.
2. **The operator's gh login was passed to every agent.** 0035 passed `GH_TOKEN`, `GH_ENTERPRISE_TOKEN` and
   `GH_CONFIG_DIR` through so the supervisor could read GitHub with `gh`. Since 0037 every worker has `Bash`, so an
   agent steered by issue text could `gh pr merge`, `gh api -X DELETE`, or send the token anywhere.

Agents never need to write to GitHub: every external effect is the orchestrator's (a job or an outbox row). They do
need to read it.

## Decision

1. **The push token leaves git config.** The workspace clones and stores the URL without credentials. The factory's
   own git commands get the login through a credential helper given on their command line
   (`-c credential.helper= -c credential.helper=!f() …`, the empty one first so no other helper answers) that reads it
   from variables set on that one git process (`FACTORY_GIT_USERNAME`, `FACTORY_GIT_PASSWORD`). A `repo_url` that
   carries a login is handled the same way. The next fetch of a clone made before this rewrites its remote URL
   without the token. An agent's own `git fetch` or `git push` has no login and fails.
2. **Agents hold no gh login.** `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` and `GH_CONFIG_DIR` are
   no longer passed (a project that lists one in `harnesses.env_passthrough` still loads; the name is ignored), and
   `GH_CONFIG_DIR` points at an empty folder in the run, so `gh` does not find the operator's stored login either.
3. **The gh broker.** For a local run the orchestrator opens a capability (a random token valid for that run only,
   closed when it ends) and the run gets a `gh` (and `gh.cmd`) first on its PATH that posts its argv to
   `POST /internal/gh` on the loopback address. The route answers only loopback requests with a live capability. The
   broker runs the real `gh` with the operator's environment minus the factory's own secrets, in the run's folder
   (never one the request names), with a 2-minute limit, and returns stdout, stderr and the exit code. It allows only
   reads: `repo view|list`, `issue view|list|status`, `pr view|list|diff|checks|status`, `release view|list`,
   `run view|list`, `workflow view|list`, `label list`, `search …`, `auth status` (not `--show-token`), and `gh api`
   when it is a GET with no body fields, no `--input` and no headers, or a GraphQL query that is not a mutation.
   Short flags with attached values (`-XPOST`, `-ftitle=x`) are read as such. Everything else is refused with the
   reason, and every call is a log line with the run.
4. **Where there is no broker** (a container run cannot reach the host's loopback; a worker-only process has no
   HTTP server), `gh` runs without a login: public repositories read as before, private ones do not.

## Consequences

- On a host where agents run as the operator's own user (no container), the operator's files are still readable by
  an agent that goes looking (`~/.config/gh/hosts.yml`, the shell history). This decision removes the login from the
  environment, the git config and `gh`'s default path; a hard boundary needs `workspace: container` (section 14).
- Reads reach whatever the operator's login can read, as `GH_TOKEN` did (`gh repo view other/private-repo`). A
  narrower scope is a narrower login for the factory's process (a fine-grained token in its `GH_TOKEN`).
- The model providers' credentials still reach the CLIs that need them (`ANTHROPIC_*`, `OPENAI_*`, the Claude login).
- Tests: workspace (no login in the clone or a worktree's `git remote -v`, an old clone cleaned, the helper answers
  `git credential fill`), harness gh-broker (no login in the run's environment, the shim first on PATH, the
  capability opened and closed with the run), orchestrator gh-broker (the read rules, the broker with a stub `gh`,
  the shim through the HTTP route; remote addresses and unknown or closed capabilities refused), and a live test
  (real Claude Code 2.1.326: the agent's `gh pr view` reached the broker and printed its answer).
