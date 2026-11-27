# Fresh installed wildcode verification - 2026-11-27

## Reset

The previous #35 execution was stopped at the user's request.
All 41 previous GitHub issues were deleted and PR #42 was closed.
GitHub retains closed PR records, so PR #42 was not represented as deleted.
New [issue #43](https://github.com/189-sketch/wildcode/issues/43) has exactly #35's original title and body, including the original malformed reference URL.
Both strings were compared directly against the saved original.
No extra issue content was added.

Old local runtime data was moved to `E:/factory-archives/old-wildcode-20261127-091424` after automatic approval rejected permanent recursive deletion.
The user deleted the project directory manually.
Only Factory configuration was restored before startup; a new PostgreSQL database, project binding, repository clone and work item were created.
The previous work-item identifier returns 404 and the previous `gh-35` worktree is absent.
The retained configuration explicitly disables admin-token login, and unauthenticated project API access returns 200.

Fresh project: `01a21a94-9c4b-77b9-9af7-ab562329a0f9`.
Fresh work item: `01a21a97-1c9e-719c-aed0-3911a8fcbdc7`.

## Observed problems

The binding verification operation created closed probe issues #44 and #45 and left them on GitHub.
Both were identified by their exact verification content and deleted after verification.
Automatic cleanup of verification probes remains a follow-up issue.

The initial installed 0.11.21 planner fetched the reference website and began real planning, then read a Factory credential file.
The read and local transcript exposure were reproduced before the [credential protection fix](../decisions/0109-protect-factory-credential-records.md).
The real CLI fixture verification passed, 0.11.22 was built and installed, and its installed bundle matched the packaged bundle by SHA-256.
The known credential was scrubbed from one Factory record and one exact native session record.
The database audit found zero matching credential rows in the four inspected runtime tables.
Credential revocation and re-authorization remain necessary.

Resuming the paused planner on 0.11.22 restored its state but initially left it idle without a supervisor job.
The intake recovery poll launched another planner about two minutes later.
The real command and initial empty queue established a delay in the [phase resume path](../decisions/0110-resume-interrupted-work-item-phase.md).
Version 0.11.23 queued its new planner directly, but a delayed earlier pause job then cancelled that newer run.
Version 0.11.24 adds cancellation cutoffs so delayed pause, stop and task-cancellation jobs cannot abort later runs.

Two PostgreSQL queue polls reported memory allocation errors shortly after the 0.11.22 restart.
Subsequent polls and read-only queries succeeded; the machine had approximately 1.3 GiB free physical memory at inspection.
Later, available virtual memory fell to approximately 76 MiB and even file-search processes failed allocation.
The real issue was paused through the normal command while packaging the cancellation fix.
Other user applications were left running.
No causal claim or permanent memory fix is made from that observation.
Process inspection later identified an orphaned Factory-owned CLI from the earlier interrupted installed-service replacement.
Its exact run identifier matched the database's `failed` / `orchestrator_restart` record and its parent was the stopped old Factory service.
Only that verified process tree was terminated.
Available virtual memory increased from roughly 0.4 GiB to 1.7 GiB while the current planner remained running.
Future service replacements must wait for queued cancellation to finish before terminating the service process.

The planner also exposed a second cleanup boundary: Claude's native project memory survived outside the Factory home.
It successfully read an old `MEMORY.md` dated November 12 with notes about old issue #6.
The affected run was paused and its cancellation completed before moving any native files.
All 19 native session directories matching this exact wildcode workspace were moved into the existing archive's `native-claude` directory.
Source and destination paths were validated before the move; global Claude settings and other projects were retained.
The old native `MEMORY.md` is absent from the active path.
The latest run `01a21ab2-9626-7208-9afe-7ca314911f49` started at 01:50:41 UTC with a newly created native session and exactly one session transcript in the recreated project directory.
Its session identifier and clean-memory observations are recorded in the live receipt's `nativeProjectReset` section.

The console opened directly without login, displayed the new issue and showed an active supervisor after resume.
Its Agent tab displays only “No plan yet” during supervisor planning, which limits visibility of the very first run.
That console limitation remains a follow-up issue.

## Validation boundary

The final installed version is 0.11.24 from the locally built npm tarball.
Its installed CLI bundle and packaged CLI bundle have identical SHA-256 `2f485da7636bf3ff8d7e40ac1323f92c9b746fde0ea82abf1787b9b4e1fd5538`.
The resume command queued its supervisor directly and run `01a21aae-7bbd-79bb-8459-8d926fec73dd` started at 01:46:12 UTC.
A delayed cancellation job carrying the earlier 01:41:18 UTC pause cutoff completed with `killed=0` and `marked=0`.
That same newer run remained running after the delayed job and continued reading skills, inspecting the clean repository and fetching reference material.
It was subsequently paused for the native-memory cleanup described above, and the latest clean session is now planning.
Its materialized settings contain the absolute Factory credential denies and its recorded transcript contains none of the known configured credential values.
The [sanitized live receipt](clean-wildcode-live-2026-11-27.json) preserves these observations.

Source type checking, production build, npm packaging and scoped formatting checks are used alongside actual installed-service and Claude Code runs.
No unit suite was run after the user's cancellation.
The website has not completed implementation or independent acceptance.
