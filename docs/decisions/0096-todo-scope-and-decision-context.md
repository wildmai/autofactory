# 0096 - Scoped TODO paths and task decision context

GH #35's plan correction narrowed broad parent globs to their actual implementation and test files.
Factory rejected those legal narrower paths because it required exact string membership in the parent list.
It also rejected an empty path list for a read-only probe.
These false failures caused additional planning turns without improving the task.

A TODO may use a parent pattern, a contained literal file, or a simple contained directory subtree ending in `/**`.
An empty list admits a read-only step and the existing execution check forbids repository edits for that step.
Absolute paths, parent traversal and unprovable pattern widening remain rejected.
The parent task's scope and final checks remain authoritative.

A supervisor deciding a task runs read-only in that task's existing worktree.
Its briefing identifies the exact directory used for relative evidence paths.
Planning and project-wide role invocations retain the repository checkout when no task directory is supplied.
This removes the need to search unrelated directories for files that already belong to the candidate.

The accepted t3 plan still stalled on its first step because execution inherited the entire parent assignment and the generic wrap-up requested every acceptance criterion.
Build the execution briefing from the current step's goal, scope and criteria, preserving the issue, handoffs, policy and rework context.
Carry the same step reporting criteria into tool-free wrap-up and repair.
File-output checkpoints apply only to writable step paths.
When the deadline interrupts a report repair, record a timeout with the previous report and validation errors.
Only independently verified steps advance the checkpoint.
The execution planner's output schema requires null project-level investigation and no-change branches at generation time.
An interrupted attempt's saved report may inform the next attempt on the same step and plan, subject to independent verification.
