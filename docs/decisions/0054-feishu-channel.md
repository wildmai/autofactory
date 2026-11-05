# 0054 — Feishu: a chat channel for everything that needs a person

Status: accepted. Extends sections 7.4 (comments), 7.5 (commands) and 3 (side effects as jobs). Generalized by 0058:
the conversation (requests, replies, forwarding) is channel-agnostic, and Feishu is one adapter.

## Problem

Everything the factory asks a person (clarifying questions, the work type, escalations, approval of a pull request)
was a comment on the issue, and answers were read only from the issue, the PR conversation or the console. People
who work in Feishu had to watch GitHub to keep work moving. The design goal is that work starts from events and
people are asked only at the top. Each ask should reach people where they already are, and their answers should come
back the same way.

## Decision

The Feishu bot is driven through `lark-cli`, as dsh-superagent-prototype does: a bot-only configuration behind a
wrapper. `FACTORY_FEISHU_CLI` names the wrapper, and no Feishu SDK is used. A project turns the channel on in
`channels.feishu`:

```yaml
channels:
  feishu:
    enabled: true
    chat_id: oc_xxx            # the group the factory posts in
    bot_open_id: ou_xxx        # optional: only a mention of the bot is a request
    allowed:                   # who may answer, approve, command and ask for work
      - { id: ou_xxx, name: Alice }
    intake: true               # a message to the bot opens an issue
    forward: attention         # attention | all (plans too)
```

1. **One thread per work item.** After the outbox posts a comment on the issue, `onSent` forwards it to the chat
   when the comment needs or informs a person: questions and clarify, ask_type, escalation, approval, no_change,
   rejected, pr_closed, done, paused/resumed/cancelled, command replies, recorded preferences, autonomy merges, and
   plans when `forward: all`. Progress noise stays on the issue: picked-up, triage, labels and phase comments.
   - The item's first message starts a thread in `chat_id` (`im +messages-send`), headed by the issue key, title and
     link. Later ones reply in that thread (`im +messages-reply --reply-in-thread`).
   - Delivery is a `channel` job. Each message carries a Feishu idempotency key derived from the outbox key, so a
     retry never posts twice.
2. **Replies are comments.** One `event consume im.message.receive_v1` process receives messages for every project.
   A reply in an item's thread from a person on `allowed` is handled as that item's comment:
   - `/factory` lines run as commands, with write access and the person as the actor.
   - Any other text is `comment.added`: it answers needs_info, and in an asking state it may become a preference
     (0048).
   - The reply is mirrored onto the issue as a factory comment (`kind=relay`), so the issue keeps the whole
     conversation. Briefings read Feishu replies from the ledger (`peopleComments`), and fence them like issue
     comments.
3. **Requests start work.** A top-level message to the bot opens an issue with the trigger label and a `kind=channel`
   marker. That covers a mention in the group (of the bot itself when `bot_open_id` is set), or any message in a
   direct chat with the bot when exactly one project lists the sender.
   - Intake trusts such an issue only when the factory's own login wrote it, as it does for scheduled issues. That
     holds even when `ignore_bots` would drop the bot's issues.
   - The new item takes the request's message as its thread, and the requester is told the issue key there.
4. **One ledger.** Every message in or out is a `channel_messages` row: direction, chat, message and root ids,
   author, text, status (`queued`, `sent`, `failed`, `handled`, `ignored`) and why. `channel_threads` maps an item to
   its thread. `GET /api/projects/:id/channel-messages` lists them. Messages that are ignored are recorded too (not a
   person, not on the list, another thread, not a request), so "why didn't it react?" has an answer.
5. **Trust.** `allowed` plays the part of tracker write access. Message text is untrusted, as issue text is: it
   reaches agents only fenced, and only through the issue comment or the ledger.

## Setup

1. Create a Feishu (or Lark) app with a bot, add it to the group, and subscribe it to `im.message.receive_v1` with
   long-connection delivery.
   - Permissions: send messages as the bot, and receive group messages that mention it plus direct messages.
   - To take replies in threads without a mention, the bot must also read all group messages. Otherwise people
     mention the bot in their reply.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-factory" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-factory" lark-cli config strict-mode bot --global
   cat > ~/.factory/lark-cli-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-factory"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.factory/lark-cli-bot
   ```

   A separate configuration directory keeps the bot apart from a personal login for the same app.
3. Set `FACTORY_FEISHU_CLI=~/.factory/lark-cli-bot` in `factory.env`, restart, and add `channels.feishu` to the
   project's settings.
   - To find the ids, mention the bot once in the group. The factory log line `feishu message` prints the
     message's `chat` and `sender` even when no project names the chat yet.

## Consequences

- The factory needs one long-running `lark-cli` process per installation. It restarts with backoff when it exits.
- A person on several projects must reply in a thread, or use the group, for the factory to know the project.
- GitHub stays the record: every Feishu answer is on the issue as well.
- Other channels (Slack, email) would add a `Lark`-like client and reuse the ledger, threads and routing.
