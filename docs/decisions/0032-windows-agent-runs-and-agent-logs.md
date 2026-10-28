# 0032 — Agent runs on Windows, and every agent event in the log

Status: accepted. Changes section 8.4 (stopping a run) and section 15 (what the log holds). Found on a Windows
host running autofactory 0.2.1 against wildcode: an item moved to `planning` and nothing followed, for hours, with
nothing in the log.

## Problem

1. **The agent CLI got almost no environment on Windows.** Agents see only an allowed list of the operator's
   variables (`passthroughEnv`), and the list held POSIX names: `PATH`, `HOME`, `USER`, `TMPDIR`. Windows needs
   `SystemRoot` (the network stack does not start without it), `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` (where
   the CLIs keep their logins and config), `TEMP` and `PATHEXT`. Its `process.env` also spells `PATH` as `Path`, and
   the case-sensitive match dropped it. `claude` started without a home, a login or a network, and waited.
2. **A hung run was never stopped on Windows.** Timeouts and `/factory stop` signal the run's process group with
   `process.kill(-pid)`. Windows has no process groups: the call throws, the error was swallowed as "group already
   gone", and the run, and with it the item, waited forever. The 10-minute planning timeout never ended it.
3. **The log did not say what an agent was doing.** Runs were not logged when they started, supervisor runs not at
   all, and agent events only went to the database, throttled to 2 a second, for the console's run log. A stalled
   item showed `planning` and nothing else.

## Decision

1. `passthroughEnv` also passes the Windows basics (`SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `PATHEXT`,
   `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`,
   the `ProgramFiles` and `CommonProgramFiles` folders, `TEMP`, `TMP`, `COMPUTERNAME`, `OS`,
   `PROCESSOR_ARCHITECTURE`, `NUMBER_OF_PROCESSORS`), and on Windows it matches names without regard to case.
   Factory secrets still match none of the names.
2. On Windows, stopping a run ends its process tree with `taskkill /pid <pid> /T /F`. There is no graceful step, so
   the SIGTERM and the SIGKILL after the grace period both force it. Runs spawn with `windowsHide`, so a detached CLI
   opens no console window.
3. Every run logs `run started` (run id, task key or label, role, harness) and `run finished` (status, error,
   cost) at info, supervisor and other role runs included, and the checker logs `checker started`. Every agent event
   (message, tool call, usage, result, error) is logged at info as `agent <kind>` with the run id and the first 1,000
   characters, unthrottled. `factory logs -f` and the console's Logs page then show each agent's work as it happens.
   The console's run log keeps its throttled copy in the database.
