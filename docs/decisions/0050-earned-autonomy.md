# 0050 — The factory sees what happens to its pull request, and a kind of work earns merging without a person

Status: accepted. Adds `pr.closed` to the section 6.1 table (awaiting_approval → rejected), a pull request poll to
the section 7.6 reconcile, `getPullRequest` to the tracker client, and `policies.autonomy` (section 16).

## Problem

1. **The factory did not see its own pull request.** Only its auto-merge (0024) and `/factory approve` moved an item
   out of `awaiting_approval`. A person who merged the PR on GitHub left the item waiting forever; one who closed it
   left it waiting too. The `pull_request` webhook was subscribed and ignored.
2. **Every PR waited for a person, however small.** Approval was all or nothing: `policies.auto_merge` for the whole
   project, or a person for each change, including a one-line footer edit. Human attention belongs at the decisions
   that need judgment, and the factory had no record to tell those apart.

## Decision

1. **Reconcile polls the pull request of every item awaiting approval** (`gh pr view --json state,mergedBy,reviews`).
   Merged → `pr.merged` (done), recorded with `by: person` and who merged it. Closed unmerged → `pr.closed`:
   rejected, sub-issues closed, and a comment that `/factory replan <what to change>` plans it again (0036). A merge
   the factory queued itself (an outbox `pr.merge` row) is left to the outbox, which records it with `by: factory`.
2. **The approval record.** For a project and a kind of work, how the newest items left `awaiting_approval`:
   approved (done by `/factory approve` or a person's merge), changed (`/factory replan`) or closed. The factory's own
   merges neither earn nor spend it.
3. **`policies.autonomy: { kinds, max_size, earn_after }`** (default: no kinds, `S`, 3). When the PR is ready and
   `auto_merge` is off, an item merges without a person only if its kind is listed, its size is at most `max_size`,
   it has no risk flag, the checker is on, nothing was judged uncertain (0046), the plan did not ask for a person,
   and the last `earn_after` items of its kind were approved unchanged. The factory says so on the issue, with how to
   take the kind back. Every check is recorded as an `autonomy.checked` event with its reason.

## Consequences

- Nothing merges on its own until a project lists a kind: autonomy is opted into, then earned, and lost again by
  one replan or close in the window.
- PRs of Linear items are not polled yet (the poll runs per GitHub binding over its own items).
- Reviews are read but not acted on here; a review that requests changes is the next decision.
