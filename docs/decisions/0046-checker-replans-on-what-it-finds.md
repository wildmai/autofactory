# 0046 — The item check replans on what the checker finds, not on a low answer alone

Status: accepted. Changes how rule C3 of the work item Check phase (0029) reads `check.acceptance`, and what C1
passes with. Found by the benchmark (0043): `wildcode-404-home` on Claude Haiku 4.5.

## Problem

The checker ran the full checks, read the merged change and reported every criterion met with evidence. Jev's
`check.acceptance` answered between 0.5 and 0.8 on several of them: middling scores are normal when a criterion is
proved by running something rather than by reading the diff. Every answer under `auto` (0.8) counted as an unmet
criterion, so C3 replanned. The new plan did the same work, the checker proved the same criteria, Jev answered the
same way, and C3 replanned again. After three replans the reopen limit ran out and C4 escalated: 31 minutes and
$2.72 for an item whose work was done. Section 6.3 already treats a low answer next to proven work as doubt (0039);
the item check did not.

## Decision

1. **A criterion is unmet** when the checker reports it `met: false`, or when the checker does not claim it and Jev
   answers under `auto`. Unmet criteria are problems: C3 replans while reopens are left, C4 escalates after.
2. **A criterion the checker proved** (`met: true`) with a Jev answer under `auto` is uncertain, not unmet. So is
   `report_consistent` under `supervisor`: Jev doubting that the report matches the change is a reason for a person
   to look, not for a new plan.
3. **C1 passes with the uncertain criteria**, names them in its reason, and lists them in the pull request
   ("Judged uncertain, for the reviewer"). An uncertain criterion turns auto-merge off, as before.

## Consequences

- A low answer alone can no longer replan; a replan needs the checker's own finding, a failed check, or a finding no
  task owns. The cost of a wrong pass is one pull request a person reviews with the doubt spelled out, instead of
  repeated plans that end in an escalation.
- A checker that claims everything met when it is not is caught by the full checks, by the reviewer findings, and by
  the person who reviews the flagged pull request; auto-merge never runs past an uncertain criterion.
