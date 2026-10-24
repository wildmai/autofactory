# 0011 — Personal tokens: the factory's own comments and PR scopes

Status: accepted (first live GitHub run, 189-sketch/wildcode)

## Problem

Section 7 assumes the factory comments as a bot account. A local-first install (0010) binds GitHub with the
operator's own token, so the factory's comments come back from the API as `user.type: "User"` with the operator's
login and `authorIsBot: false`. Each one was then read as a human comment: `comment.added` for the work item (an
item in `needs_info` would go back to triage on the factory's own clarifying questions) and a human comment in
supervisor briefings and Jev state.

## Decision

A comment whose first line is the factory marker (`<!-- factory:v1 kind=… -->`, which every factory comment has
because `comment.upsert` finds comments by it) is the factory's own: `authorIsBot` is true in every GitHub path
(poll, issue view, webhook). The author check stays, so a bot account still works the same way. A person who
copies the marker into a comment only gets that comment ignored.

Comments from the operator without the marker stay human, so the operator can still use `/factory` commands
from the same account the factory posts as.

## PR updates without read:org

`gh pr edit` and `gh pr ready` query fields (reviewers, projects) that need the `read:org` scope. A fine-grained or
classic token with only `repo` (and `project`) creates the PR but cannot update it, so the item reached
`awaiting_approval` with a draft PR, and the outbox rows behind it waited. An existing PR is now updated with
`PATCH repos/{repo}/pulls/{n}` and marked ready with the `markPullRequestReadyForReview` mutation, which need only
`repo`. A failure to mark it ready is no longer swallowed; the outbox retries it like any other write.

## Not changed

The Linear client treats any comment by the key's own user as the factory's. With a personal Linear key, the
operator's own comments and issues would count as the bot's. No Linear key exists on this host to test against,
so this is left as is until it can be tried live.
