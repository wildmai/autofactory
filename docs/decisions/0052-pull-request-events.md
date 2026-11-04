# 0052 — Pull request webhooks and PR conversation comments reach the work item

Status: accepted. Extends sections 7.5 (comments and commands) and 7.6 (webhooks and the reconcile poll).

## Problem

0050 and 0051 act on what happens to the factory's pull request (merged, closed, a review requesting changes), but
only through the reconcile poll, every `FACTORY_POLL_SECONDS` (default 300). The `pull_request` webhook was subscribed
and dropped at intake, and reviews were not subscribed at all. And people review a pull request in its own
conversation: a `/factory replan …` written there was never read, because the factory only read the issue's comments.

## Decision

1. **Webhooks.** `pull_request` and `pull_request_review` deliveries name a pull request; intake finds the work item
   that owns it (`tracker_links`, entity `pr`) and runs `syncPullRequest`, the same code the poll runs: it reads the
   PR from the API and acts. A webhook only makes it sooner, so a late, repeated or out-of-order delivery is harmless.
   The factory's hook subscribes to `pull_request_review` too; `verify` adds missing events to an existing hook.
2. **PR conversation comments are the item's comments.** An `issue_comment` on a pull request the factory owns goes
   to `handleComment` of its work item: `/factory` commands, write-access checks, deduplication and preference
   learning (0048) apply as on the issue. Without webhooks, reconcile reads the conversation of every open item's
   pull request with the same comment cursor. A comment on a pull request the factory does not own is ignored.

## Consequences

- One more API call per open item with a pull request on each poll.
- With a public URL, merges, closes, reviews and PR comments act within seconds; without one, within a poll.
