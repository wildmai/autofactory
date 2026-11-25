# 0097 - Step inputs, evidence and repeated timeouts

The planner owns the original assignment, handoffs and parent rework.
Execution gets the approved step, applicable project rules, predecessor evidence and candidate paths.
The parent TODO ledger is an orchestrator responsibility.
A worker retry gets the latest available evidence for that same step within the same approved plan, even if intervening attempts produced nothing.
Unverified claims never advance the ledger.
After the worker and project checks succeed, persist the candidate commit and report before launching independent review.
If verification is interrupted, a clean matching HEAD can go straight back through checks and review.
A newer blocked event supersedes that candidate.
The supervisor compares verified step keys on timeouts as well as explicit TODO failures.
The first-output checkpoint runs within the step's own work window and may request a report on the evidence already obtained.
The final decision on claimed completion belongs to checks and independent review.
Claude's tool interface accepts an empty object for an absent wait, which is converted to the canonical null before validation.
Malformed or nonempty waits continue through the normal validator.
Missing final usage from a productive interrupted call must be identified in the ledger.
