# 0080 — Approval rules: a call a person must approve pauses the run, and the same session goes on

Status: accepted; amended by 0086. Adds `tools.ask` to role specs (section 9), the task state `held` and two task events to section
6.2, the run status `deferred` and the `tool_approvals` table (section 5, migration 0011), and the commands
`allow` and `deny` (section 7.5). Prompted by Anthropic's "Building always-on agents" (November 2026): an unattended
run that reaches a consequential action defers the call, the person's answer comes back as an event, and a new run
resumes the saved session, while the worker gets on with other work.

## Problem

A role's tool rules had two answers: a call is allowed, or it is refused. Some calls fit neither. A deployer may run
the preview deploy but should not run the production one without a person; a worker may publish a package only
when someone says so. Today such a command is denied (the seed deployer denies `./scripts/deploy-prod.sh` and
`git push`), so the work stops at it and a person does it by hand, or it is allowed and nobody is asked.

Refused calls do not need this (0037 sends them to the console, and the next run has the rule). Since 0037 allowed
the common tools by default they are rare: on the bench every refusal was a control role in plan mode or a
read-only role trying to edit, both rightly refused.

## How Claude Code defers a call (checked with 2.1.326)

A `PreToolUse` hook may return `permissionDecision: "defer"` in a `-p` run. The tool does not run; the turn ends
with a result whose `stop_reason` is `tool_deferred` and whose `deferred_tool_use` holds the call's `id`, `name` and
`input`; the pending call stays in the session. `claude -p --resume <session>` with no prompt fires the hook again
for that call: `allow` runs it and the agent carries on, `deny` hands the agent the reason. A hook's `if` field takes
one permission rule, so Claude Code matches the rule itself and the hook starts only for matching calls.

Checked by hand: one gated call defers and runs after an allow on resume. When the agent makes several gated calls in
one message, none of them runs; the result names one of them, and on resume that one gets its decision while the
agent issues the others again, with new ids, which defer again. So nothing gated runs without a decision.

## Decision

1. **`tools.ask`** in a role spec: rules in Claude Code's syntax (`Bash(./scripts/deploy-prod.sh:*)`,
   `Bash(npm publish:*)`, `mcp__deploy__promote`). A call matching one waits for a person. Default `[]`; the seed
   roles are unchanged. Deny rules still win: a call both denied and asked about is denied. Only Claude Code runs
   honour them: a Codex run of a role with ask rules fails at once with that reason rather than run the calls
   unasked.
2. **The hook.** For a role with ask rules, the run's `settings.json` gets one `PreToolUse` handler per rule (its
   tool as `matcher`, the rule as `if`) running `node <run>/approval-hook.mjs <run>/approvals.json`. The script
   answers from the decisions in `approvals.json` (the call's id, or a call with the same tool and input, so a call
   the agent issues again after a parallel batch is not asked twice) and defers anything else. It is written into
   the run folder, which a container run mounts at the same path, and needs only `node`.
3. **The run ends `deferred`.** The adapter reads `tool_deferred` before checking the output, so no repair or
   wrap-up turn follows, and returns the status `deferred` with the call and the session. The run row keeps the
   status; its cost counts as any run's.
4. **The task is `held`.** `running --run.deferred--> held` records a `tool_approvals` row (the task, the run, the
   session, the call, the ask rule it matched, `pending`) and tells people: one comment on the issue (forwarded to
   Feishu with other attention messages), an `attention.changed` event, and the console's approvals list. A held task
   holds no harness slot, and the stalled-work pass (0033) leaves it alone: it waits on a person.
5. **People decide.** `/factory allow [task]` and `/factory deny [task] [reason]` (the task key may be left out when
   only one task is held) from anyone who may command the factory, or Allow once and Decline in the console, which
   send the same commands. The decision is stored on the approval and `held --approval.decided--> ready` follows,
   the same cycle, so the tick starts the task when a slot is free.
6. **The session resumes.** The next run of a task with a decided approval resumes the task's session with an empty
   prompt and every decided approval of that session in `approvals.json`. The hook answers the pending call, and the
   agent continues where it stopped. A deny reaches the agent as the tool's result with the person's reason.
7. **Cancel and stop.** Stopping, cancelling or replanning a held task works as for any open task; its pending
   approval becomes `cancelled`. A paused item keeps its held tasks held.

## Consequences

- Production deploys, publishes and other irreversible steps can be done by the factory, one person-approved call at
  a time, instead of being impossible or unguarded. Operators add the rules in `role.yaml` or the Agent roles screen.
- A held task waits as long as people take. Reminders (0060) do not cover held tasks yet.
- The session must still exist on resume (Claude Code keeps sessions 30 days by default). One that is gone fails the
  run, and R2 retries the task with a fresh session, where the agent will ask again.
- The liaison (0059) does not approve calls: approval is an explicit command, not something read into free text.
- Tests: harness approvals (hook script answers, settings, deferred results, no repair turn, Codex refuses), the
  fake Claude runs the hooks from `--settings`, engine transitions, orchestrator approvals (defer, hold, allow and
  deny commands, resume with an empty prompt, cancel).
