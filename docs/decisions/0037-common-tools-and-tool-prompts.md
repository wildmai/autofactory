# 0037 — Every role may use the common tools, and a refused call asks the console

Status: accepted. Changes the section 9 seed roles' `tools` and the default of `tools.allow`, extends 0030 (a
task's tool rules are the role's current published ones, like its limits) and 0023 (refused calls are recorded with
the rule that would allow them). Asked for by the operator: narrow allow lists kept refusing everyday calls
(`node -e`, `npm install`, `gh`, a web page), and each refusal cost a cycle.

## Decision

1. **The common tools are allowed by default.** `Read, Grep, Glob, Edit, Write, NotebookEdit, Bash, WebFetch,
   WebSearch, Task, Skill` (`COMMON_TOOLS` in `packages/harness`). A role that names no `tools.allow` gets them, and
   every seed role lists them, so the console shows the whole list: to refuse a tool, take it out of allow and put
   it in deny. Roles that do not change code (checker, reviewer, supervisor) list no write tool and deny `Edit` and
   `Write`. The seeds keep only the denies that define a role: `Bash(git push:*)` everywhere (the factory pushes),
   `Edit(src/**)` for analyst, architect and tester, `Edit(server/**)` for frontend, `git commit` for the checker,
   `deploy-prod.sh` for the deployer. `WebFetch` and `curl` are no longer denied. `config/` updates seed roles
   nobody edited (0035); edited roles keep their rules.
2. **A control run still never writes.** Write tools stay denied for control runs and role runs outside a worktree
   (0035), whatever the allow list says. Role runs (supervisor modes, analyst clarify) now keep every role's
   rules; a worker role is no longer cut down to the read tools there.
3. **A refused call is a prompt in the console.** Claude Code's `permission_denials` are stored on `run.finished`
   (task runs and role runs) as `{tool, detail, rule}`, where `rule` is the narrowest useful rule:
   `Bash(git push:*)` for `git push origin main`, `Bash(node:*)` for `node -e …`, the tool name otherwise. Every
   console screen lists the selected project's refusals from the last 14 days, by role and rule, with an editable
   rule and **Allow** / **Dismiss**. Allow publishes a new role version with the rule in `allow` and every deny
   rule that covers it removed (the prompt names them). An open draft is kept as the newest version, with the same
   change. Dismiss hides the refusal until the role is refused it again. Both are recorded as events
   (`role.tool_allowed`, `role.tool_dismissed`).
4. **Tool rules take effect on the next run.** A task keeps its pinned prompt and skills, but its tool rules, like
   its limits (0030), are the role's current published ones, so an allowed rule applies to the next run of any
   task of that role, including tasks already planned. The next cycle's briefing no longer lists a refused call
   whose rule was allowed after the run.

## Not done

The refused run is not paused for an answer. Claude Code can ask an MCP tool for each permission
(`--permission-prompt-tool`), but a run waiting for a person spends its `max_minutes` and holds its slot; the
factory runs unattended. The run carries on without the call, and the operator's answer applies from the next run.

## Risk

`Bash` allowed means a role can run any command, including the supervisor, which reads untrusted issue text and
has the operator's `gh` login when `GH_TOKEN` is passed through (0035). Writing workers could already run any code
through their check commands' runtimes (0023). Factory secrets are never in an agent's environment (section 14).
An operator who wants a narrower role removes `Bash` and lists commands, or adds deny rules.
