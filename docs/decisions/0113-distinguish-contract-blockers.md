# 0113 - Distinguish concrete contract blockers across rework rounds

## Observation

The live wildcode issue #43 stopped at T2-contract cycle 3 with NP2.
Cycle 2 had reported import-limit response behavior and the missing book-title input.
Cycle 3 confirmed those corrections and reported different contradictions in import-requirement field definitions and an error-response example.
The stored progress marks named requirement IDs but omitted the concrete contract findings.
The standstill rule recognized a strict reduction of failures, so replacing one set of blockers with another still triggered the previous standstill's escalation.

## Decision

Include each blocking contract finding's file and title in the existing finding fingerprint alongside routed findings.
A changed set of concrete findings lets normal Act rules assess the new evidence instead of automatically treating it as a repeated standstill.
Line numbers are excluded because unrelated edits can move an unchanged defect.
An unchanged finding set retains the existing progress and repeated-standstill rules.
Tree changes alone still do not prove progress.
Required contract-check failures still prevent acceptance and implementation remains behind the contract gate.

Existing progress marks without finding metadata are compared as an empty finding set.
Their first comparison with concrete contract findings establishes the missing baseline.

## Verification

Reproduce through the installed service and console using the existing issue and database.
Install the updated package and use the normal retry command without changing the issue body, manually accepting a failed check, or editing task state directly.
Record the actual state progression and subsequent contract check separately from the website's final acceptance.
Do not run the Factory unit suite, following the user's instruction to validate in wildcode.
