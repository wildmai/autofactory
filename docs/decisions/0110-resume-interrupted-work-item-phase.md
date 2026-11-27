# 0110 - Restart the interrupted phase when resuming

Date: 2026-11-27.

## Evidence

The fresh wildcode issue #43 was paused during planning and its planner was cancelled.
The installed resume command returned success and restored `planning`, but queued only a scheduler tick.
There were no tasks yet, so the queue initially became idle without launching a new planner.
The existing intake recovery poll eventually launched one about two minutes later.
This was reproduced through the normal HTTP command in the real installed service.

A separate delayed pause job then executed after a later resume and cancelled the newly started planner.
Its work-item-wide matching included runs that did not exist when pause was requested.

## Decision

Resume from planning restores that phase and queues its supervisor operation in the same engine transaction.
Other phases retain the existing scheduling and recovery paths.
In particular, replanning retains its existing recovery of the earlier replan reason from queue history.
The existing resumed comment, status synchronization and clearing of `paused_from` remain unchanged.

Every new item-level or task-level cancellation job carries its transition timestamp as a cutoff.
Database kill requests and local abort-handle matching exclude runs started after that cutoff.
Delayed or retried cancellation therefore cannot cancel a later resumed run.
Existing queued cancellation jobs without a cutoff keep their prior behavior for compatibility.
Database matching uses the run's recorded start time; local check handles use their registration time.

This corrects the resume behavior in section 6.1 without introducing a separate recovery command or direct database mutation.
Verification uses pause and resume on the same installed wildcode issue, followed by inspection of the new run and materialized permissions.
The final installed run also receives a deliberately delayed cancellation job with the earlier pause cutoff to verify that it survives.
No unit tests are executed, following the user's instruction.
