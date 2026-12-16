# 0122 - End the processes an agent leaves running

Status: accepted. Amends section 8.4 (process groups and kill on timeout).

## Problem

A live run on wildcode (GH #78, 2026-12-15) left five headless Chrome processes running after its frontend and
checker runs had finished, about 1 GB on a 4 GB host. The agents had started them through Playwright for browser
checks. The harness only signalled the CLI's process group on a timeout or a cancel, never after a normal exit, and
Playwright starts each browser in a process group of its own, so even a group kill would have missed them. A process
that inherits the CLI's stdout (`node server.js &`) has a second effect: the output stays open after the CLI exits,
and the harness waited for it until the run's timeout.

## Decision

- `spawnStreaming` puts a random `FACTORY_RUN_PROCESS_MARK` in the CLI's environment. Every process the CLI starts
  inherits it, also one that leaves the process group or the session.
- When the CLI exits, the harness ends every process that carries its mark: SIGTERM, then SIGKILL after two seconds.
  When the CLI's output is still open 1.5 seconds after its exit, the harness does this then, so `close` follows and
  the run does not wait for its timeout.
- On a normal exit the process group itself is not signalled: an empty group's id can belong to another process by
  then. The marks cover the CLI's descendants. Timeout and cancel keep the group kill of section 8.4.
- Marks are read from `/proc/<pid>/environ` on Linux and `ps -E` on macOS. Windows keeps `taskkill /T` on timeout and
  cancel (0032). A container run ends with its container.
- The run log says how many processes were ended, so an agent's missing cleanup shows in its transcript.

Ending them is consistent with the role prompts, which already ask agents to stop the servers and browsers they start.
A process that clears its environment (`env -i`) escapes the mark; that is accepted.

## Consequences

Tests: packages/harness/test/process.test.ts (a detached child is ended once the CLI exits; a child holding the CLI's
output does not hold the run until its timeout; marks are read from /proc and nothing unmarked is touched).
