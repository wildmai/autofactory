# 0051 — Events start work: a red default branch and a review that requests changes

Status: accepted. Adds a built-in schedule `factory:main-health` (section 15), `policies.watch_default_branch`
(section 16), and change-request reviews to the pull request poll of 0050 (section 7.6).

## Problem

A person still triggered almost everything: an issue with the label, or a comment. Two events that obviously mean
work did not reach the factory at all:

1. **The default branch goes red.** The factory found out only when its next item's checker failed on the base and
   escalated (C4, 0029): it reported the problem instead of fixing it. Many repositories, wildcode among them, have
   no CI that would tell anyone either.
2. **A reviewer requests changes on the factory's pull request.** The review was ignored; the reviewer had to know to
   write `/factory replan <note>` on the issue instead.

## Decision

1. **`factory:main-health`**, every 15 minutes when `policies.watch_default_branch` is on (default off: it opens
   issues by itself). When the default branch has a new head, the factory runs the project's required check
   commands there in a throwaway worktree. If one fails, it opens an issue for itself through the outbox, the same way
   a schedule does (section 15): trigger label plus `factory:scheduled`, the scheduled marker with playbook `bug`,
   the failing commands and their output tails, and "do not skip or delete a failing test". Intake trusts it because
   the factory's own login wrote it. One such item at a time: while one is open, a newer red head opens nothing.
   Every check is a `main_health.checked` event with the head and the failed checks.
2. **A review with `CHANGES_REQUESTED`** on the pull request of an item awaiting approval becomes
   `/factory replan <note>` from the reviewer: the note is the review body and its line comments (`path:line: text`).
   It goes through `applyCommand`, so the reviewer needs write access, the review id is the command's source (one
   replan per review), the factory acknowledges it on the issue, and the note feeds project preferences (0048).

## Consequences

- The check commands run on the factory host every time the default branch moves; projects whose checks are heavy
  leave the watch off.
- The red-branch item follows the bug playbook; its failing check is the reproduction, so the reproduce task (0044)
  can only confirm it.
- GitHub does not let an account request changes on its own pull request: where the factory's token is the operator's
  account (0011), change requests come from other people only.
