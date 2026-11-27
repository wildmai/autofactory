# 0112 - Distinguish investigations from final decisions

Date: 2026-11-27.

## Evidence

The installed wildcode run for issue #43 kept T1-spec in `deciding` after several successful supervisor invocations returned `action: accept`.
Those outputs also populated `investigate` with requests explicitly saying that no further investigation was needed.
The old strategy dispatched any nonempty investigation request before applying the selected action.
It therefore launched additional tester and Analyst runs instead of accepting the completed document.
The investigation workers then searched Factory transcripts for facts the supervisor had already established.

The same real run also experienced a PostgreSQL outage with Windows shared-memory allocation error 1455.
Database logs establish the resource failure, but do not establish which process caused the host's memory pressure.
The existing database was recovered without clearing its runtime records.

## Decision

Add the explicit `investigate` action to the supervisor response contract.
Only that action may dispatch an investigation worker.
The other actions are final decisions and reach Act with `investigate` normalized to null.
This also tolerates unused placeholder objects produced by compatible providers without interpreting their natural-language contents.
The selected action is authoritative; Factory does not infer intent from phrases such as “no further investigation”.

An investigation action must name a concrete nonempty worker request.
An empty investigation request produces a visible supervisor failure rather than reaching the task state machine as a final action.
Question-only decisions retain their prohibition on external investigation.
Existing investigation repetition checks and failed-check acceptance guards remain active.
Act rejects an unfinished investigation response at its final-decision boundary.

This updates the decision protocol in section 12 and the ambiguous dispatch behavior of [0067](0067-the-supervisor-delegates-commands.md).
It requires no database migration because investigation requests are control-run outputs and are consumed before final task decisions are persisted.
The raw run output remains available for audit.

## Verification

Reproduction used the actual installed issue, decision outputs, worker dispatches, candidate document and queue.
Verification uses the same work item after installing the fix, without manually accepting its task or weakening any criterion.
The expected evidence is a terminal T1 decision followed by dependent task scheduling through the engine.
No unit suite is executed, following the user's instruction to verify in wildcode.
Installed 0.11.26 produced the expected progression: the real supervisor accepted T1-spec and the engine automatically started T2-contract.
The [live receipt](../verification/issue43-explicit-decision-2026-11-27.json) records the decision and dependent task state.
