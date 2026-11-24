# 0089 - Contract alignment and evidence-driven rework

## Contract gate

The feature playbook uses an architect contract gate when the plan has both frontend and backend work.
All implementation tasks depend on the same gate tasks and the analyst and architect keep their work in the specification and contract directories.
Scaffolding follows the gate as developer work.
The architect traces mandatory requirement IDs to contract behavior and examples.

On Check, a brief, tool-free reviewer reads the issue, human clarifications, and the committed Markdown specification and contract.
An approved check records the candidate commit and reviewed paths before Act can release the dependent tasks.
Contract contradictions go back to the architect with source locations and corrections.
An unclear requirement or unavailable review waits for a product decision or check recovery.
When a replan replaces a specification or gate, dependent work that was previously accepted needs fresh verification.

## Check evidence and convergence

The check ledger distinguishes absent execution checks from passing checks.
Node and Vitest test commands that report zero tests cannot pass the configured test check or reuse an older test cache entry.
Windows shell errors for missing commands use the existing environment-escalation path.

Act records the candidate tree and compares verified criteria, required checks, and unresolved blockers across rounds.
If the evidence fails to improve, the supervisor gets one chance to change the approach before the next standstill waits for a person.
Checks and Act serialize by task and cycle across workers, and Act commits its decision and task transition together.
A supervisor decision has at most one targeted investigation, with a five-minute limit for each decision or probe run.
Successful probe evidence can be reused within the same task cycle for the same commit, role version, configured checks, and request.
