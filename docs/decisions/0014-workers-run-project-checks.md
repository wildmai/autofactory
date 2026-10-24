# 0014 — Workers see and may run the project checks

Status: accepted (second live GitHub run, 189-sketch/wildcode GH #18). Extends sections 8.1 and 8.3.

## Problem

The factory runs the project's command checks (`checks.build|typecheck|lint|test|custom`) after every worker run,
but the worker was never told what they are, and the role allowlist decides whether it may run them. In GH #18 the
frontend role (`Bash(pnpm test:*)` only) could not run `node --test tests/*.test.mjs`. The agent stopped at the
permission prompt and reported `partial`. The factory then ran the same command, and it passed. Because the
report was not `done`, decision 0013 did not apply, `act.failure_class` was split (top `missing_info` at 0.38),
and R7 escalated good work.

## Decision

- The worker prompt has a `## Checks` section after `## Paths` that lists each command check as configured. It
  tells the agent to run them as written, to note a blocked one under risks rather than work around it, and that
  an unrun check alone does not make the work `partial`.
- Claude Code worker runs get an exact `Bash(<command>)` allow rule for each check command and for each part of a
  compound one (`a || b`, `a && b`, `a; b`). These are the operator's own commands, which the factory already runs
  in the same worktree. Role `deny` rules still win. Control roles keep `Read,Grep,Glob`.
- Reviewer runs get no checks section and no rules, since the factory runs no command checks for them.
