# 0023 — Writing agents may run the project's runtime and everyday tools; refused calls are reported

Status: accepted (from 78 live runs on 189-sketch/wildcode)

## Problem

Role allow-lists are written for one stack: the frontend role may run `pnpm test` and `pnpm lint:a11y`, the tester
`npm test` and `npx playwright`. Decision 0014 added each project check command as an exact rule. On wildcode
(plain HTML, `node --test tests/*.test.mjs`) 21 of 78 agent runs had tool calls refused: `node` 37 times (mostly
`node -e` to check contrast or parse output), writes to `/tmp` 10 times, and `git status`/`git diff`/`git checkout
--`, `grep`, `mkdir`, `sed`, `ls`, `cat`. On GH #60 that blocked T5: it could not attach the `node -e` evidence its
criteria asked for, and the item escalated. Refusals were invisible to Act and to the next cycle: Claude Code lists
them in the result event's `permission_denials`, and the adapter ignored that field.

Refusing `node -e` protects nothing on a host without a container runtime: the agent writes a test file and runs
the allowed check command, which executes it. The trust boundary is the worktree plus the checks, not the list of
interpreters.

## Decision

For Claude Code runs of a writing role (not `control`, not `permission_mode: plan`):

- **Runtime:** each program the project's check commands run is allowed with any arguments (`Bash(node:*)` for
  `node --test …`). Only plain program names count: no paths (`./scripts/x.sh`) and no shell syntax.
- **Everyday tools:** `WORKER_UTILITIES` (`ls`, `cat`, `head`, `tail`, `wc`, `sort`, `uniq`, `diff`, `grep`,
  `find`, `sed`, `awk`, `tr`, `cut`, `mkdir`, `cp`, `mv`, `touch`, `echo`, `printf`, `test`, `true`, `sha256sum`,
  `git status|diff|log|show|restore`, `git checkout --`).
- **Scratch:** each run gets `runs/<id>/scratch`, passed with `--add-dir`, set as `TMPDIR`, and named in the system
  prompt instead of `/tmp`.
- The role's deny list still applies (`git push`, `curl`, `WebFetch`, …), and `allowed_paths`/`forbidden_paths`
  checks still judge what changed.
- **Refusals are reported:** the adapter reads `permission_denials` into `RunResult.permissionDenials`; the
  `run.finished` event stores them, the orchestrator logs a warning, the Act and recover briefings list them, and
  the next cycle's prompt says which calls were refused and what is allowed instead.

Codex runs are unchanged: `workspace-write` already lets them run commands in the worktree.

## Not changed

This does not isolate agents from the host. For that, configure the Docker sandbox (`sandbox.mode: docker`); Claude
Code's own bash sandbox (bubblewrap) is a possible later option on hosts without Docker.
