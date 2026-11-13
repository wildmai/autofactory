# 0078 — Jev judges the change itself; R5C accepts without a supervisor run when the checker verifies

Status: accepted. Changes section 10.3 (the check.acceptance state, catalog version 2) and adds rule R5C to section
6.3, between R5 and the supervisor band.

## Problem

In the ledger every accept was R8: 62 of 92 check.acceptance answers landed in the supervisor band, at 0.3–0.5, on
criteria the supervisor then confirmed by reading the files itself ("the acceptance scores were low only because the
evidence came from the agent's own report, so I read the worktree files myself"). Jev saw the agent's claim, the
checks and a diff *stat*, never the change, so it could not tell evidence from a claim. Each of those supervisor runs
cost more than the task's Jev calls together.

## Decision

- **The patch.** The checks job takes the change's patch (`diffExcerpt`: 3 lines of context, the files the report's
  evidence cites first, lockfiles and generated files named but not shown, 4,000 characters a file, 12,000 in all)
  and gives it to every check.acceptance question and the report_consistent question, inside the untrusted fence.
  The questions say to check a claim against the patch. Catalog version 2, so no answer from the old state is reused.
  The fallback prompt and failure-class state use compact JSON.
- **R5C.** When the checker is on for the item (it verifies the merged work end to end after every task is
  accepted), a task whose run succeeded, whose required checks passed, whose report is done (or review approves),
  that claims every judged criterion met with evidence, and whose every Jev answer is at or above the supervisor
  threshold, is accepted by rule. Below the band, a claim missing, a failed check or no checker: as before.
- **The supervisor gets the patch too** (8,000 characters) when it does decide, and is told to read it before
  opening files.

## Consequences

- Fewer supervisor runs per task; the checker remains the end-to-end gate. The weekly calibration report shows
  whether R5C's accepts hold up (overrides, reopened findings).
- Tests: act (R5C and its limits), workspace diffExcerpt, jev state.
