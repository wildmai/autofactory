# 0100 - Preserve a missing-output checkpoint through minor findings

GH #35 s2 reached its six-minute first-output checkpoint with no file changes.
The resulting partial report included a minor path-ownership finding.
The TODO executor treated that finding as an external blocker and cleared the first-output flag.
Only major or blocker findings can now defer this checkpoint through the external-finding route.
Explicit blocked questions, permission failures and genuine waits keep their existing handling.
The partial report and its minor findings remain available as evidence.
Retry lookup includes valid incomplete reports from older executors that stored the parent run as succeeded.
Such reports remain unverified and supply the next worker with the observations and missing evidence.

The supervisor subsequently searched repository files for the TODO plan that lives in the Factory database.
The TODO gate now includes the current unverified step in its detail.
The decision briefing supplies that step and verified checkpoint keys directly from the event ledger.
The supervisor can choose a concrete recovery against the recorded objective and exit criteria.
