# 0047 — The benchmark runs on a real GitHub repository

Status: accepted. Extends the benchmark (0043); no change to the factory itself.

## Problem

The benchmark ran every task against the in-process fake tracker and a bare git remote. That tests the factory's
decisions, but not what an operator meets: `gh` and its errors, GitHub's API and rate limits, sub-issues, labels,
real pull requests, pushing over HTTPS with a token, and comments polled rather than injected. The operator asked for
validation on GitHub instead of fake scripts.

## Decision

1. **`pnpm bench --github <owner/repo>`** runs the tasks whose repository is that GitHub repository through the real
   `GithubClient`: the factory binds the repository with `GH_TOKEN` (environment, or that one line of `.env`), clones
   and pushes over HTTPS, and the bench opens the issue, posts the scripted replies and reads the factory's comments
   and pull request with `gh`. The orchestrator, its database and the `claude` CLI stay local, as before.
2. **The bench plays the person as the token's own login.** Its replies carry no factory marker, so they count as a
   person's (0011).
3. **Its own trigger label, `factory-bench`.** A repository the bench runs on may have real `factory` issues (wildcode
   had #150 open); the bench's factory never sees them.
4. **Preflight refuses to start** when the token cannot push, when an open issue is assigned to the token's login
   (the factory takes those too, section 7.1), when an open issue still has `factory-bench`, or when the default
   branch has moved off the commit the tasks' hidden tests are pinned to. Tasks with `setup/` are skipped: they need a
   change on the default branch first.
5. **Never merged, always cleaned up.** `auto_merge` is off whatever the overrides say. After a task is judged and
   the factory has stopped, the bench closes the pull request, the issue and its sub-issues, and deletes the branches
   the factory pushed for that issue (`factory/<key>`, `factory/tasks/<key>/…`). `--keep` leaves them for
   inspection, but still takes the trigger label off so the next task's factory does not pick the issue up again.

## Consequences

- A GitHub run writes to a real repository: issues, comments, two closed binding-check issues per task (the
  sub-issues check of `verify`), labels and short-lived branches. Only use a repository the operator owns.
- The bench polls GitHub every 20 s and asks for a reconcile after each of its own writes, to stay well under the
  API's hourly limit.
- The fake mode stays the default for local runs without a token; both modes share the runner and the scoring.
