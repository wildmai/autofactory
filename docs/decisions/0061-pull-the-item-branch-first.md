# 0061 — Pull the item's branch before working on it

Status: accepted. Changes section 11.3 (the integration branch) and the push in 7.6.

## Problem

People may push to the factory's branch (`factory/<key>`): a fix while reviewing the pull request, or, since 0060, a
conflict resolved by hand. The factory never read those commits. Its next push (`--force-with-lease` against the
remote-tracking ref it had just fetched) replaced the branch with its own copy, and the person's commits were gone.
The new tasks of a replan did not see them either.

## Decision

The factory pulls the item's branch before it works on it, and never pushes over what it did not pull.

- **Pull first.** Before a task worktree is made or reused, before a task merges into the branch, before a
  `pr-refresh` and before every push, the workspace fetches and takes in `origin/factory/<key>`
  (`WorkspaceManager.pullIntegration`): nothing when the factory's branch already contains it, a fast-forward when the
  factory has nothing newer, a merge (`factory: take the commits pushed to …`) when both moved. Work on one item's
  branch runs one step at a time.
- **People's changes reach the agents.** A replanned task starts from the branch with the person's commits, and a
  person's change that conflicts with a task's work is caught when the task merges, as any merge conflict: rework,
  with the conflict as feedback (section 11.3).
- **The push names what it saw.** `--force-with-lease=refs/heads/factory/<key>:<the remote commit it pulled>`: a push
  that lands in between is refused by git, and the next attempt pulls it.
- **A conflict at the push is a person's call.** When people pushed after the last task merge and their commits
  conflict with the factory's, the factory pushes its work to `factory/<key>-unmerged` instead, leaves the branch as
  people left it, and escalates the item (`stalled`) naming the files. The person merges `-unmerged` into the branch,
  resolves, pushes, and `/factory approve` integrates and publishes again, on top of their commits.
- A `pr-refresh` (0060) pulls first too, so a conflict resolved on the branch by hand is what it brings up to date.

## Consequences

- The integration branch may carry people's commits and a `take the commits` merge. When bisect (0029) finds that
  such a merge broke a check, it names no task, as with the default-branch merges of 0060, and the checker's rules
  handle an unplaced failure as before.
- `factory/<key>-unmerged` stays on the remote after it is merged; delete it with the branch.
