# 0123 - Judge the checker's criteria with the merged evidence

Status: accepted. Amends 0029 and 0046 (uncertain criteria in the PR body).

## Problem

On wildcode GH #78 (2026-12-15) the PR listed every criterion, `npm test` included, under "Judged uncertain — a
person should check these", while the issue comment said every task passed and the checker found every criterion
met. The checker's `check.acceptance` judgments were asked with `checks: []`, no test output and no patch: the full
checks that had passed on the merged commit (0066) and the merged change were not in the state. The judge saw only
the checker's own claim, found the evidence missing (0.35, "not met, medium" from the fallback), and every proved
criterion came out uncertain. A task's own judgment has always had its checks and its patch (0078).

## Decision

- The checker's `check.acceptance` state carries the full checks that passed on the commit it judged (the
  `integration.checked` result of 0066, when it ran on exactly that head) and the merged change's patch against the
  default branch, with the files the checker's evidence cites first (0078).
- When the full checks did not run on that head, the checks stay empty, as before: the checker ran them itself and
  its report holds the evidence.
- The PR body's section says what an uncertain criterion is: one the checker reported met, with the checks passing,
  that the independent judgment was not sure of. It stays a request for a person to look before merging, and still
  turns auto-merge off.

## Consequences

Tests: e2e/fake/checker.test.ts (the checker's criterion judgments carry the passed checks and the patch; the test
fails without the change), packages/trackers/test/trackers.test.ts (the PR section's wording).
