# 0087 — A lost job is not a queue error: it is said once a minute, with pg-boss's reason

Status: accepted. Amends 0086 §4 (the log line when a job's heartbeat is lost).

## Problem

0086 logged `job <queue>/<id> lost its heartbeat while it ran` as a `job queue error` (ERROR) whenever pg-boss
aborted a job's signal. pg-boss 12.38 aborts it in three cases:
- the heartbeat finds that the worker no longer holds the job's claim (another process failed it, a late heartbeat
  let pg-boss fail or retry it, or it ran past `expireInSeconds`);
- the handler overran its expiry;
- the worker is stopping and the handler is still running after the grace period.

Every case was reported the same way, at ERROR, and the message named a cause (the heartbeat) that was often not
the cause. `tick` runs every five seconds, so on a busy or slow project the line repeated without end, and every
stop with a job in hand added one more.

## Decision

1. **Stopping is not losing.** Once the queue begins to stop, an aborted signal is ignored. The listener is removed
   when the handler returns, so a job that already finished is never reported.
2. **A lost claim says what happened.** The report carries the queue, the job, pg-boss's own reason (for example,
   "is no longer active under this worker's claim") and how long the handler had run.
3. **Once a minute per queue, at the level it deserves.**
   - The log says it at most once a minute per queue, with how many more were lost meanwhile.
   - `tick` is idempotent and sent again every few seconds, so a lost tick is a slow tick: debug.
   - Other queues get a warning that says what follows. On queues pg-boss retries, the job may run again beside
     the first; on queues it does not retry, the handler carries on and its result lands.
4. Real queue errors (pg-boss's `error` event) stay errors.

## Consequences

- A project whose ticks are often lost will show it at debug only. A warning on another queue is the sign worth
  following: a database too slow to renew heartbeats, or a pool too small for the queues it serves.
- Tests: queue. A job failed by another process is reported once, with pg-boss's reason. A job still running when
  the queue stops is not reported; without the guard the test fails. The logger's rate, levels and messages are
  tested as well.
