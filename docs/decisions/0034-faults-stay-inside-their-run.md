# 0034 — A failing tool, bad agent output or an error around a run stays inside that run

Status: accepted. Extends section 8.4 (process control and logs) and section 6.4 (recovery). A tool an agent runs
may fail, and its output may be anything. Neither may stop the work item's workflow, the job or the factory.

## Problem

1. **A tool's failure was already the agent's to handle.** Claude Code hands a failed tool call (a non-zero exit, a
   refused edit) back to the agent as an error `tool_result`, and Codex reports a failed command item. The run goes
   on, and only the final result decides the run's status. The factory did not log these failures, though, so an
   agent stuck on a failing tool showed nothing in the log.
2. **Agent output could take down the whole factory.** Each agent event is stored for the console without waiting
   (`void appendEvent(...)`). Postgres refuses the NUL character in jsonb (`unsupported Unicode escape sequence`),
   and a tool that prints a binary file puts one in the agent's text. The failed insert was an unhandled rejection,
   and Node ends the process on one. Every run in the process died, every item with it. The same NUL in a report
   failed the run's own write, so the job threw and the task stayed `running`.
3. **The stream's line handler had no guard.** A throwing event sink, or a transcript write on a full disk, was an
   uncaught exception in the stream callback. That also ended the process.
4. **An error around a run left the task hanging.** The harness job is not retried by the queue. A throw while
   preparing or finishing a run (git, the tracker, a role that would not load, a database hiccup) left the task in
   `running`, and from 0033 on that lasted until the resume pass found it minutes later.

## Decision

1. Failed tool calls are logged as `agent tool` events, `tool failed: <error>`, and change nothing else.
2. The adapter drops NUL characters from every event text and from the run's output. The events ledger drops them
   from event data as a last guard.
3. Event sinks cannot fail a run. The stream handler, the adapter's per-line work (transcript, parsing, each event)
   and `logAgentEvents` catch their own errors, and the run goes on. The console's run log is stored through
   `storeRunLog`, which logs a failed write and drops it. One live-event listener that throws does not stop the
   others.
4. A harness job that throws fails its run with `job_failed: <message>`, like a crash: R2 retries it once with a
   fresh session, then escalates. Other tasks and items are not touched. If even that write fails, the next poll's
   resume pass picks the task up (0033).
5. `factory start` and the orchestrator's entry point log a stray unhandled rejection or uncaught exception at error
   level and keep running, instead of exiting. Work items, runs and jobs live in the database, and the resume pass
   continues whatever the error interrupted. Tests and embedders of `createApp` do not get these handlers.
