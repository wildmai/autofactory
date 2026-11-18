# 0083 — A worker can wait: a blocked report may set a timer, and the task resumes when it fires

Status: accepted; amended by 0086. Adds `wait` to the `work_report` contract (section 12), the task state `waiting` with the events
`run.waiting` and `timer.fired` and the effects `timer.set` and `timer.cancel` (section 6.2), the `timers` table
(section 5, migration 0013) and the `wake` command (section 7.5). Prompted by Anthropic's "Building always-on agents"
(November 2026): a run can schedule its own future wake-up instead of polling or giving up.

## Problem

Only code wakes the factory: schedules, reminders and the watchers (0060). An agent that finds its work depends on
something time will settle (an upstream release that is due, CI on another pull request, a deploy that is
propagating, a rate limit) has two choices: spin in its run until the time limit, or report `blocked`. A blocked report
goes to Act, which escalates it (R4) or spends a rework or retry cycle on a task that only needed to wait. Either way
a person is asked, or a cycle is spent, for something no person has to decide.

## Decision

1. **The contract.** `work_report.wait` is `{ minutes, reason }` or null. It counts only with `status: blocked`:
   "nothing is wrong with the work; ask me again in `minutes`, because `reason`". Workers are told so in their
   briefing; reviewers' reports have no `wait`.
2. **The task waits.** When a run succeeds with a blocked report that sets `wait`, the task goes `running → waiting`
   (`run.waiting`) instead of to the checks, and a `timers` row records when it fires, why, the run and its session.
   The same transaction posts one short comment on the issue (the `timer.set` effect) saying until when and why, and
   how to go on now. A waiting task holds no run slot and costs nothing.
3. **Limits.** `minutes` is held between 5 and 1440 (a day; an agent that needs longer waits again). A task may wait
   at most 3 times; after that a blocked report with `wait` is an ordinary blocked report, so Act and the supervisor
   decide as before. The cap counts the task's timers, so a retry or replan does not reset it for the same task.
4. **The timer fires.** The schedules loop (every 30 seconds) fires due timers: in one transaction per timer it marks
   the row fired, records `timer.fired`, and moves the task `waiting → ready` (`timer.fired`, effect `schedule`), so
   it waits for a run slot like any ready task. The next run resumes the session (0073) with what changed, after a
   note: the wait is over, what it was for, to check whether that is settled, and how many waits are left.
5. **People can end it.** `/factory wake [task]` (write access, as every command; the task key may be left out when
   one task waits) fires the timer now, and the note says who ended the wait. Stopping, cancelling or replanning the
   task cancels its timer (`timer.cancel`, in place of `run.kill`, which has no run to kill).
6. **Visible.** The console's board flags the item ("Waits until 14:30 UTC · <reason>"), and the task shows `waiting`.

## Consequences

- An item can stay in `executing` with nothing running for up to a day at a time, three times per task; the reminder
  and stall watchers do not treat a waiting task as stuck (it is not `running`).
- The supervisor and the liaison set no timers. The supervisor's runs end in an action, and a task's wait is the
  worker's to judge; the liaison's follow-ups to people are the reminders of 0060.
- Tests: engine (the waiting transitions and their effects), orchestrator timers (limits, the transaction, the comment,
  firing, wake, cancel), contracts (the new field keeps the strict-mode rules), and fake e2e (a worker waits, the
  timer fires, the resumed run gets the note and finishes; `/factory wake` ends a wait early; stop cancels; the cap).
  A one-off probe with real Claude Code (haiku) set `wait: 90` for a release due in 90 minutes and left it null for
  an open question no time would settle.
