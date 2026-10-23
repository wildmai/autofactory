# 0007 — Linear client, code host and harness choice (M4)

Status: accepted (M4)

## Linear field names are not yet verified live

Section 7.1 asks for an introspection query in M0. No Linear key exists on the build host, so
`packages/trackers/src/linear/client.ts` uses field and input names from Linear's public schema (`issue`,
`issues(filter:)`, `issueCreate`, `issueUpdate`, `commentCreate`/`commentUpdate`, `issueLabelCreate`,
`issueRelationCreate` with `type: blocks`, `cycles(filter:)`, `webhookCreate` with `secret`, `attachmentCreate`,
`team.members(filter:)`). `packages/trackers/test/linear.live.test.ts` writes `introspection.json` when run with a
key; until then the client is covered by unit tests against a scripted GraphQL transport.

## Linear specifics

- Identity: a Linear user's `displayName` is the "login" used for commands and the trigger policy; the bot is the
  API key's viewer. Comments by the viewer or with a `botActor` are bot comments.
- Command permission: an active, non-guest member of the bound team.
- Webhooks carry no repository-like key, so `/webhooks/linear` finds the binding whose webhook secret validates
  the `Linear-Signature` (and the 60 s timestamp window). The raw body is stored inside
  `{ source: 'linear-webhook', bindingId, body }`; intake re-reads the issue and comments through GraphQL instead of
  trusting the payload's shape. Linear has no webhook ping: verification reports the webhook as created (warning)
  and deliveries prove themselves.
- Due dates go to the team cycle whose dates hold the due date (`cycle.assign`); `milestone.upsert` is a no-op on
  Linear. Blocking is `relation.blocks` plus `Blocked by STO-12` text. Sub-issues are child issues (`parentId`).
- Closing maps to the first workflow state of type `completed` (completed) or `canceled` (not planned).

## The code host is GitHub

Linear has no pull requests. `integrateJob` sends `pr.upsert` to the project's GitHub binding when there is one;
for a Linear issue it also queues a Linear `pr.upsert` that carries the PR URL (`{{link:pr:<id>:url}}`) and
becomes an attachment on the issue. Link placeholders now resolve across providers in the same project (same
provider first). With no GitHub binding (Linear plus a plain `repo_url`), no PR is opened: the pushed
`factory/<key>` branch is the deliverable, `integration.pushed` is recorded, and the approval comment names the
branch instead of a PR.

## Harness choice for tasks the plan leaves at null

A reviewer runs on the other harness from most of the work it reviews (its dependencies), so a second model
looks at the change. Any task whose preferred harness is not available uses the other one, so a host without
Codex still finishes plans that name Codex roles by default.

## Task order

Tasks created in one transaction shared `created_at`; `applyPlan` now spreads them by 1 ms in plan order so every
list (API, plan comment, PR body) is stable.
