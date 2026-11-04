# 0053 — Benchmark tasks that start from an event, on a throwaway repository

Status: accepted. Extends the benchmark (0043, 0047). No change to the factory.

## Problem

0050–0052 make events start and steer work: a red default branch, a PR merged or closed by a person, a comment in the
PR conversation. Validating them on GitHub means breaking a default branch and merging pull requests, which the
bench must never do to a real project such as wildcode.

## Decision

- **`sandbox: true`** tasks run only on a repository whose name contains `sandbox` (`--github owner/…sandbox…`).
  Before each such task the bench force-pushes the task's starting files as one fresh commit to the default branch.
  Pushing, resetting and merging refuse any other repository.
- **`trigger: red_branch`**: the bench starts the project with `watch_default_branch` on, pushes `setup/` as a commit
  that breaks the checks (the task must be `starts_red`), runs the main-health job, and follows the issue the factory
  opens for itself.
- **`after_pr: { comment, finish }`**: when the PR is ready, the bench comments in its conversation as the person, waits
  until the item leaves awaiting approval and comes back, then merges or closes it and waits for the factory to see
  that (done, or rejected).
- `sandbox-red-main` does all three on `tools/bench/repos/sandbox`; its hidden tests need both the fix and the
  `max()` the PR comment asked for.

## Consequences

- A sandbox repository has to exist under an account the token can push to; its history is rewritten by every run.
