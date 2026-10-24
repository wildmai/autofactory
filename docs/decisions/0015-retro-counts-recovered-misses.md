# 0015 — The retro counts misses that were recovered

Status: accepted (after the GH #7 and GH #18 live runs). Clarifies the role retro in section 15.

## Problem

The retro counted a task as a miss only when it ended unaccepted or took more than one cycle. A task that was
escalated and then accepted after `/factory retry`, or that a replan replaced after a failure, looked like a clean
first-cycle success or was left out. In both live runs every frontend problem was of that kind (R7 escalations,
replans), so the retro would have seen nothing to improve.

## Decision

- A settled task is a miss when it did not end accepted, took more than one cycle, or had any non-accept decision
  (retry, rework, replan, escalate).
- A `superseded` task counts as settled when it had a non-accept decision. A task that a replan only carried over
  does not count.
- The other thresholds stay: 5 or more settled tasks per role in 7 days, and the draft is never published by the job.
