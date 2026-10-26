# 0017 — The reconcile poll interval is configurable

Status: accepted (2026-10-26). Changes the 5-minute interval in sections 7.3 and 13 into a default.

## Problem

Section 7.3 polls each binding every 5 minutes, as a backstop for missed webhooks. A local install from npm has
no `FACTORY_PUBLIC_URL`, so no webhook: the poll is its only way to see a labelled issue, and a user who labels
an issue just after a poll waits up to 5 minutes with no sign that anything will happen. Nothing could shorten it.

## Decision

- `FACTORY_POLL_SECONDS` (environment or `~/.factory/factory.env`) sets the reconcile interval per binding.
  Default 300; minimum 30, and anything lower or not an integer fails at start-up with the variable named.
- One poll costs two `gh issue list` calls plus one comment listing per open work item (GitHub) or the Linear
  equivalent, so 30 s stays far below GitHub's 5,000 requests an hour per token.
- The binding's Webhook check (`no FACTORY_PUBLIC_URL; polling every …`) and the `factory start` banner name the
  configured interval, so the wait is visible.
- Webhooks stay the fast path; the interval is per process, not per project.
