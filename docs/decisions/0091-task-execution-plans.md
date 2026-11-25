# 0091 - Persisted execution plans within tasks

Every task creates an execution plan before work begins.
The plan uses the existing Plan contract and contains ordered TODO steps owned by the task's role.
Each step identifies its objective, allowed paths, dependencies, applicable acceptance IDs, and observable verification.
Code validates complete acceptance coverage, unique keys, dependency order, role ownership and path scope before saving the plan.
An independent plan review checks semantic coverage and actionable, verifiable steps.
An invalid plan cannot start a work turn.
Factory feeds the proposed plan and concrete structural or semantic validation errors back to the planning agent for correction within the same run.
The agent preserves valid steps and turns any required investigation into an executable TODO with a blocking question and observable exit condition.
Corrections use the existing run budget and permit at most two additional planning turns.
A repeated identical plan and validation failure stops correction early with actionable feedback for the supervisor.

The orchestrator executes one step per bounded agent invocation.
Each step report is checked against configured project commands, the actual change, and a separate evidence review.
Verified steps record a Git commit, report, check results and review in the event ledger.
The next invocation receives the remaining plan and prior evidence.
An interrupted attempt resumes at the first unverified step while the original scope and recorded commits still hold.
A rework after a completed plan creates a fresh plan using the task's current feedback.
The task's existing full acceptance and Act rules remain the final gate for integration and dependents.
A required task check also prevents acceptance while any TODO remains unverified.

Execution plans and step results are visible in work item detail alongside task records.
Read-only tasks use observable answer or review evidence and follow the same planning protocol.
Costs are persisted after each invocation so a later interruption preserves completed invocation usage.
