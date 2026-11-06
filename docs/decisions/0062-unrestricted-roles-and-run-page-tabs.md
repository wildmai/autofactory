# 0062 — Unrestricted roles, and the run page in tabs

Status: accepted. Adds to section 9 (role permissions) and section 13 (the Run detail screen).

## Problem

**Permissions.** To test a role end to end, people want an agent that is never stopped by a permission check: what
`claude --dangerously-skip-permissions` gives by hand. `role.yaml` already accepted
`permission_mode: bypassPermissions`, but the console offered only `acceptEdits`, `plan` and `default`. Codex had no
open sandbox at all. Even in bypass mode the factory still passed the role's `--allowedTools` and `--disallowedTools`,
and checked a Codex role's denies after the run, so "allow everything" took several edits and still did not happen.

**Run page.** Run detail stacked the conversation, PDCA cycles, task plan, agent card, a 420px log, the work report,
checks, the supervisor note and the tracker mirror in one column. While a run was going, the part people watched
(the log, the checks) sat several screens down.

## Decision

### Unrestricted roles

A worker role is **unrestricted** when its permission for the CLI it runs is the open one:

- Claude Code: `permission_mode: bypassPermissions`. The run gets `--permission-mode bypassPermissions`, the mode
  `--dangerously-skip-permissions` sets, and **no** `--allowedTools` or `--disallowedTools`.
- Codex: `sandbox: danger-full-access` (new in the schema). The run gets `--sandbox danger-full-access` (and the same
  `sandbox_mode` in its config.toml, with `approval_policy: never` as before). It has the network. The role's
  rules are left out of the prompt and are not checked after the run.

`isUnrestricted(role, harness)` in `@factory/harness` decides it for the CLI the run actually uses, so a harness
fallback reads the right field. The role's tool rules are kept in the spec, unused, so turning the mode off restores
them.

What stays:

- Control roles (supervisor, liaison and the other `group: control` roles) are never unrestricted: plan mode and
  read-only tools, whatever their permissions say (section 8.1).
- A Codex reviewer (`output_schema: review`) still runs read-only.
- The factory's own deny rules in the run's `--settings` file (reading its secrets) stay.
- Budgets, timeouts, deterministic checks, allowed and forbidden paths, and the Jev gate all still apply. The mode
  removes the CLI's prompts and rules, not the factory's checks on the result.

In the console, **Allow everything** on a role's Runtime card sets both CLIs' permissions to the open values in one
click, so switching the harness keeps the role open. It shows a warning with **Turn off**, which puts back what the role
had before (or the defaults, `acceptEdits` and `workspace-write`, when it was saved open). The change is an ordinary
draft that is saved and published like any other. The role list marks such roles **Unrestricted**. The permission
select lists the open values too.

Claude Code refuses bypass mode when it runs as root. The factory runs agents as the orchestrator's user, in a
container too (`--user uid:gid`), so this only matters when the orchestrator itself runs as root.

### The run page in tabs

Under the header and its actions, Run detail has four tabs, each sized to fit one screen:

- **Overview**: the selected task's PDCA cycles and the task plan, which is where a task is selected. The supervisor
  note and the tracker mirror sit beside them.
- **Agent**: the live agent log, which fills the height of the window and scrolls on its own. Beside it are the task's
  facts, its time budget and the latest work report.
- **Checks**: the latest cycle's deterministic checks, Jev acceptance gate, failure class and the rule applied. Beside
  them are the task's findings.
- **Conversation**: the messages, scrolling in their own box with the newest message in view, and the reply form.

Agent and Checks have a task picker, so the selected task can change without going back to Overview. The tab badges
show the task count, a dot while the agent runs, the latest cycle's check result (`2 failed`, `passed`), the
message count, and a dot when the item waits on a person. The tab is kept in the address (`#agent`, `#checks`). The
Monitor's **Answer** link (`#conversation`) opens the Conversation tab. With no tab in the address, the page opens on
Conversation when the item waits on a person (`needs_info`, `awaiting_human`, `escalated`), and on Overview otherwise.
