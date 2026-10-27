# 0025 — Codex roles: deny rules in the prompt and a `role_rules` check after the run

Status: accepted. Implements the "Tool rules for Codex roles" paragraph of section 9.

## Problem

A role's `tools.allow` and `tools.deny` are Claude Code permission rules. The Claude adapter passes them as
`--allowedTools` and `--disallowedTools`, so the CLI enforces them. Codex has no per-tool allowlist, and the Codex
adapter ignored both lists. Section 9 says to map them to the nearest control: a network deny to a sandbox without
network, and a path deny to "a check after the run that fails the task if a denied path changed". Only the first
existed (`network_access: false`, or a read-only sandbox). The seed `frontend` role runs on Codex with
`Edit(server/**)` and `Bash(curl:*)` denied, and nothing checked either; the agent was not even told about them.

## Decision

- **`roleDenies(deny)`** (`packages/harness/src/tool-rules.ts`) turns the deny list into what can be checked:
  - `Edit(glob)`, `Write(glob)`, `MultiEdit(glob)` and `NotebookEdit(glob)` become denied paths, and a bare
    `Edit` or `Write` becomes `**`. A leading `/` or `./` is dropped.
  - `Bash(cmd:*)` denies `cmd` with any arguments. `Bash(cmd)` denies exactly `cmd`.
  - It leaves some rules out on purpose. `WebFetch`, `WebSearch` and network commands are already blocked by the
    sandbox. A bare `Bash` is left out because Codex reads files through the shell, so it cannot work without one.
    `Read(...)` rules are left out because a read leaves no trace to check.
- **The prompt.** `codexPromptHeader` adds a `## Role rules` section after the role prompt. It names the denied
  paths and commands and says the factory checks them after the run.
- **The check.** For a Codex task, the checks job reads the run's transcript and collects every
  `command_execution` item's command. `runChecks` then adds a required **`role_rules`** check right after
  `forbidden_paths`. The check fails when the run changed a denied path, or ran a denied command. A command is
  matched after removing a `bash -lc '…'` wrapper, splitting on `&&`, `||`, `;`, `|` and newlines, and dropping
  leading `VAR=value` words. A prefix matches only on a word boundary, so `git push` matches `git push origin x`
  but not `git pushy`. A failed `role_rules` check is a failed required check like any other: Act classifies it,
  and the next cycle's prompt shows the check's summary.
- Claude Code tasks get no `role_rules` check: the CLI already enforces their rules while they run.

## Not changed

- **Allow lists are not checked for Codex.** Under `acceptEdits`, Claude Code does not restrict edits to the
  `Edit(...)` globs in its allow list either. The task's `allowed_paths` (`forbidden_paths` check) remain the
  limit on which files a task may change. Checking command allow lists would flag the `ls`, `cat` and `rg` that
  Codex reads with.
- **Denied commands are detected after the run, not blocked.** Codex `execpolicy` rules
  (`$CODEX_HOME/rules/*.rules`) could forbid them up front, but `codex` is not installed on the build host
  (0001), so their format and their effect on `codex exec` cannot be contract-tested. Add them, with a live test,
  once Codex is installed. Until then a denied command that needs the network fails in the sandbox anyway, and any
  other denied command fails the task.
