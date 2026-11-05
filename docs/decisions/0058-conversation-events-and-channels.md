# 0058 — The conversation apart from its channels: issues and answers from the console

Status: accepted. Extends sections 7.3 (intake), 7.4 (what the factory writes), 13.1 (HTTP API) and 13.2 (live
events), and generalizes 0054 (Feishu).

## Problem

A person could start work only by opening an issue on GitHub or Linear (or by asking the Feishu bot), and could answer
the factory's questions only on the issue or in Feishu. The console showed that an item needed info but offered no
way to give it: "Open run" led to a page with no questions and no reply box.

The code had the same shape as the problem. What a reply *means* (commands, `comment.added`, a preference to learn,
a mirror onto the issue) was written twice, once for issue comments (`handleTrackerComment`) and once for Feishu
(`handleFeishuEvent`); opening an issue for a request lived inside the Feishu module; and forwarding what the factory
posted was a Feishu call in the outbox's `onSent`. Adding a third place people talk (the console) would have meant a
third copy of each.

## Decision

Separate the conversation (what was said, about which work item, by whom) from the channels it travels on (where
people are). `apps/orchestrator/src/conversation.ts` owns the conversation; channels are adapters in
`apps/orchestrator/src/channels/`.

1. **Three domain events, the same on every channel.** Each is an `events` row (so on the live stream) and has one
   implementation:

   | Event | Raised by | Effect |
   | --- | --- | --- |
   | `issue.requested` | `requestIssue()` | an `issue.create` outbox row on the project's tracker with the trigger label and a `kind=channel` marker |
   | `message.received` | `receiveMessage()` | `/factory` lines run as commands; any other text is `comment.added` (answers needs_info; in an asking state may become a preference, 0048); from a channel other than the tracker, a `kind=relay` mirror onto the issue |
   | `message.posted` | `postMessage()` | after the tracker took a person-facing comment: delivered to every other channel the project uses |

2. **Channels are adapters.** A `Channel` (`channels/channel.ts`) may `deliver` a posted message (queueing a job,
   never sending inline) and may tell a requester their issue was `pickedUp`. `AppContext.channels` lists them:
   - **Tracker** (`channels/tracker.ts`): an issue comment is `receiveMessage` with the commenter's write access. The
     issue is the record, so nothing is mirrored.
   - **Feishu** (`channels/feishu.ts`, 0054): chats, threads, mentions, the allowed list and lark-cli. A thread reply is
     `receiveMessage`; a request to the bot is `requestIssue`; `deliver` posts in the item's thread (plans only with
     `forward: all`); `pickedUp` binds the request's thread.
   - **Console** (`channels/console.ts`): the new-issue form is `requestIssue`; the run page's reply box is
     `receiveMessage` as the operator (`Operator`), with write access because the console is signed in with the admin
     token (13.3). It delivers nothing: the console reads the ledger and the live stream.

   Another channel (Slack, email) is one adapter: no change to the conversation, the engine or the other channels.

3. **One ledger for every channel.** `channel_messages` now also records the tracker's side: each person-facing
   comment the factory posted (`direction=out`, channel `github`/`linear`, with the resolved text) and each person's
   issue comment (`direction=in`). A message posted to several channels shares one key (`messageKey`, derived from the
   outbox key) across its rows. So:
   - `GET /api/work-items/:id/conversation` is one query: each factory message once, with its deliveries
     (`github: sent`, `feishu: queued`...), and people's messages from every channel, in time order.
   - An issue comment delivered by both the webhook and the poll is handled once (unique per channel and message id).
   - Briefings (`peopleComments`) still read issue comments fresh from the tracker, and add the ledger's messages from
     other channels only, so nothing is read twice.

4. **Requests are trusted like scheduled issues.** The marker names the channel (`channel=console message=<id>`, plus
   `chat=` for Feishu); intake accepts the issue without the write-access check only when the factory's own login wrote
   it (0054). The `issue.create` row links to the request (`channel_request`), so once the tracker returns the issue
   the sender ingests it at once, as it does for schedules: no wait for a webhook or the 5-minute poll. This also
   speeds up Feishu requests.

5. **Which tracker.** A requested issue goes where the factory's own issues go: GitHub when the project binds it, else
   Linear (`issueProvider`, also used by schedules and the red-branch watch). The console's form names the target
   (`acme/site on GitHub`, `team STO on Linear`) and is disabled until a binding exists; the API answers 409 then.

6. **Links resolved before delivery.** `OutboxSender` passes `onSent` the op with `{{link:...}}` placeholders resolved,
   so a forwarded approval carries the PR's URL, not the placeholder (a bug in 0054's forwarding).

### API

| Method and path | Purpose |
| --- | --- |
| `POST /api/projects/:id/issues` `{ title, body?, requestId? }` | Open an issue on the project's tracker; 202 `{ requestId, provider, duplicate }`. `requestId` (a UUID the form generates) makes a retry open one issue |
| `GET /api/work-items/:id/conversation` | The item's conversation (above) |
| `POST /api/work-items/:id/messages` `{ text, messageId? }` | Reply as the operator; `{ result: 'comment' \| 'commands' \| 'duplicate' }` |

`issue.requested`, `message.received` and `message.posted` join the stream's event types; `channel.message` (0054) is
replaced by `message.received`.

### Console

- Monitor: **New issue** opens a dialog (title, description) and says where the issue will be opened. The item appears
  on the board as soon as intake takes it. A needs-info card in the attention queue offers **Answer**, which opens the
  run page at the conversation.
- Run detail: a **Conversation** card (highlighted while the item waits on a person) with the issue description, the
  factory's messages and their deliveries, people's messages labelled with their channel, and a reply box. Lines
  starting with `/factory` run as commands; Ctrl+Enter sends.

## Consequences

- An answer given in the console or in Feishu is on the issue too (`**Operator** on the factory console:`), so the
  tracker still holds the whole conversation, and other people see it where they work.
- The console has one identity, the operator, as it does for commands. When the console gets per-person sign-in, the
  author is the only thing that changes.
- The ledger grows by one row per person-facing comment and per issue comment. Conversations of items from before
  this version show only what Feishu recorded; their issues have the rest.
- An edited issue comment is not handled again (it has the same id). Before, an edit was a second `comment.added`.
