# 0124 - Say what done means for the pull request, and honour merge_on_approve

Status: accepted. Implements section 9's `merge_on_approve`; keeps section 6.

## Problem

On wildcode GH #78 (2026-12-15) `/factory approve` moved the item to done and the factory posted "**Factory** is
done with this item. Thanks!" while PR #80 was still open and unmerged. Section 6 is right that an approved item is
done for the factory (`awaiting_approval → done` on `command.approve` or `pr.merged`), but the comment read as if
the work had landed, and nothing told the person the merge was theirs. Separately, `policies.merge_on_approve` was
parsed and never used: section 9 says `/factory approve` merges the PR when a project sets it, and it did not.

## Decision

- The state machine is unchanged: approval still makes the item done.
- When an approval makes the item done and the project sets `merge_on_approve`, the same transaction queues one
  `pr.merge` outbox row (squash, as for 0024's auto-merge), unless the item has no PR or a merge is already queued.
  Its `pr.merged` on send is ignored, the item being done already.
- The done comment says what happened to the pull request:
  - merged (`pr.merged`): done, the pull request was merged;
  - approved with a merge queued: the factory is merging it, and the person merges it if GitHub refuses;
  - approved without one: the pull request is approved but still open, a person merges it;
  - no pull request: the work is on the integration branch.

## Consequences

Tests: e2e/fake/m3-tracker.test.ts (approval leaves the PR open and the comment says a person merges it; with
`merge_on_approve` the approval merges the PR exactly once).
