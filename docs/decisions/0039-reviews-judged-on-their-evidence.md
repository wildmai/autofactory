# 0039 — A review is judged on its evidence, and low scores alone never replan it

Status: accepted. Narrows F2 (0029) in section 6.3, extends 0031 (what `check.acceptance` sees for a review) and
maps the supervisor's free-text triage `kind` (section 12) to a work kind. Found on wildcode GH #132 (Linux, 0.2.6):
a small site change spent $8.74 in 31 minutes and stopped at the account's usage limit, unfinished.

## Problem

1. **Every review looked unmet.** `check.acceptance` asks about each criterion with the report's claim for it. A
   work report has `acceptance[]`; a review has only a verdict, findings and a summary, so every criterion of a
   review read "Report claim for AC1: no claim" and Jev answered 0.04–0.13, though the reviews approved with a
   file:line table for every criterion.
2. **F2 replanned on those scores.** F2's problems included any acceptance answer below the supervisor threshold.
   An approving review with no blocker or major finding, all checks passing and a done report was replanned three
   times (T5, T7, T8); each replan added another "final" review, test or report task, judged the same way. The
   loop cost $3.97, 45% of the work item, and ended at the usage limit. A writing task with the same low scores
   goes to the supervisor (R8), which accepted all four of #132's.
3. **A triage kind that is not a kind failed the job.** The supervisor answered `enhancement` and then
   `enhancement (site redesign + content addition)`; the work item update failed on the enum, the triage job
   failed after its run, and the stall pass resumed it two minutes later. Two triage runs ($0.31) were wasted.

## Decision

1. For a review, the claim for each criterion is built from the review: met when the verdict is `approve` and no
   blocker or major finding names the criterion; the evidence is the verdict, the findings on that criterion and
   the summary.
2. F2 replans only on what the task found: blocker or major findings, a `request_changes` verdict, a failed
   required check, or a report that is not done. Low acceptance answers alone fall through to R5 and R8, as for any
   task: the supervisor decides.
3. The supervisor's triage briefing names the kinds. An answer that is not one maps to the closest kind by its
   words (`bug`, `fix` to bug; `doc` to docs; otherwise feature), and routes no higher than the supervisor.
