# 0120 - Skip and delete failed tracker writes

The Monitor's failed tracker writes offered Retry as their only action.
Operators can now skip or delete a dead outbox row from its attention card.
This extends the outbox status contract with `skipped`.

Skip retains the row and its idempotency key with status `skipped`.
Automatic revival and delivery exclude skipped rows.
Task issue detection and pull request cleanup respect this decision.
Delete removes the dead row.
Both actions write an audit event and close that row's attention in the same transaction.
Row locks serialize these actions with competing decisions, and requests against active or completed writes receive a conflict response.
Deletion asks for confirmation in the console.
Existing work-item and harness attention actions retain their own workflows.

Browser verification exercises Skip, cancelled deletion, confirmed deletion, reload persistence and the narrow-screen layout.
API tests cover terminal-state protection, automatic revival and concurrent decisions.
