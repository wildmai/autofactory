# 0106 - Isolate independent contract review context

The 0.11.18 live retry successfully reused the architect's candidate and read the complete 75KB evidence artifact.
The reviewer then inspected implementation files from the task worktree and exhausted its three-minute budget.
The generic reviewer role, producing task's memory and candidate working directory expanded a document-consistency check into implementation review.

## Decision

An independent review receives operation-specific entry and exit instructions in addition to its configured role.
Those instructions also constrain its report-only continuation.
Contract alignment compares the issue, approved specification and committed contract; implementation review remains a separate responsibility.
The producing agent's task memory is excluded from the review prompt while the evidence directory remains available read-only.

Large-document reviews run in a Factory-owned evidence repository containing the committed document snapshot.
The separate Git root supports both harnesses without exposing the application's source tree as the review workspace.
The existing review budget, schema and acceptance rules remain in force.

## Verification

End-to-end assertions check the operation instructions, report scope, absence of producer task memory and separate evidence Git root.
Both Claude Code and Codex contract review paths retain complete committed evidence and checks-only recovery.
Real contract conflicts still hold dependent developers until correction.
