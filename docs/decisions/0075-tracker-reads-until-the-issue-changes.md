# 0075 — Tracker reads are kept until the issue changes

Status: accepted. Adds to section 7.3 (reconcile) and section 8.3 (where the issue text comes from).

## Problem

Every briefing read the issue and all its comments from the tracker: each worker run, supervisor plan, decide and
triage, checker and investigation, and the Jev triage state. A three-task item made a dozen identical `gh issue
view` calls. Each reconcile poll also re-read every open tracked issue that was not in the labelled listing, one call
each, to notice hand edits.

## Decision

- **CachedTracker.** Each tracker client is wrapped so `getIssue` is read once and kept until the issue changes:
  an intake event for it (webhook or poll) forgets it, a listing that shows a newer `updatedAt` forgets it, and any
  outbox write of the factory's own that names it forgets it. A read is used for at most 15 minutes even when
  nothing was seen, so a missed webhook between quiet polls cannot keep it stale for long. Concurrent readers share
  one call; callers get copies.
- **Changed since.** A tracker may list every issue updated since a time in one call (`changedSince`; GitHub:
  `GET /repos/{repo}/issues?state=all&since=`, pages of 100). The poll then re-reads only the tracked issues in that
  set, from the last poll's time less a minute. Without it (Linear, the fake), the poll re-reads them all, as before.
- Each poll's `reconcile.cursor` event records when it polled (`polled`), the time the next poll asks from.

## Consequences

- Tests: trackers cached.test.ts (one read until a change, forgotten on events and writes, maximum age, copies),
  e2e:fake runs every scenario with the cache in place.
