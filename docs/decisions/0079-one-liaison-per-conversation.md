# 0079 — One liaison at a time per conversation, answering every message waiting there

Status: accepted; amended by 0086. Extends 0059 (the interaction layer) and 0060 (conversation without a work item). Adds
`channel_messages.liaison` (section 5, migration 0010) and a `messages` list to the `message.answered` event.
Prompted by Anthropic's "Building always-on agents" (November 2026): serialize runs per inbox, and batch pending
events so several quick messages get one reply.

## Problem

Each free-text message queued its own `interact` job, keyed by the message, on a queue that ran four jobs at once.
A person who wrote twice in a row ("use Plan B", then "and stop the frontend task") started two liaison runs side by
side. Each read only its own message and the ledger as it was before either acted, each posted its own reply, and
each could ask for an action: a `replan` and a `stop` could both be applied, in either order, from runs that did not
know about each other. The same applied to two replies in one Feishu thread or to the console's Ask the factory.

## Decision

1. **A lane per conversation.** An `interact` job runs in the in-process lane of its conversation (`interactLane`):
   the work item, or for a message that names no item, the project, channel and thread (its first message). One job
   at a time per lane (capacity 1); other conversations are not held up. The job is still queued once per message,
   so nothing is lost when a message arrives while a run is live: its job waits for the turn.
2. **Each run answers everything waiting.** A message the liaison is to read is marked `liaison = 'waiting'` when its
   job is queued (trusted free text outside `needs_info`, and every project message). The run reads every waiting
   message of its conversation, oldest first, and the briefing shows them under "The messages to answer" with
   their authors and times: answer them together in one reply, return at most one action, and when they ask for
   different things the latest message decides. After the reply is queued they become `answered`. A later job whose
   message is already answered does nothing.
3. **The latest message speaks for the batch.** The reply goes where it was written (a pull request conversation, the
   issue, the thread), the action is its author's command (`interact:<channel>:<message>` as the source), and its id
   keys the reply. The `message.answered` event lists every message answered. In project mode a request for work
   carries the whole thread's text.
4. **Safe to retry.** Messages are marked answered only after the reply; a run cancelled with the orchestrator leaves
   them waiting, and the retried job answers them. A message queued before this change has no mark and is answered
   by its own job as before.

## Consequences

- A burst of messages costs one or two liaison runs instead of one per message, and gets one or two replies.
- Jobs waiting for their lane hold one of the queue's four slots until the run ahead finishes; most return at once,
  their message already answered.
- The lane is in process, like 0060's: one worker process per database until runs get leases (0059, phase 3).
- Not done here: a short wait before the first run, so that messages typed in one burst share even the first
  reply.
- Tests: orchestrator liaison-turns.test.ts (one run and one action for a burst, a message during a run gets the next
  turn and never a second run beside it, a cancelled run leaves messages waiting, unmarked old messages, threads
  apart in project mode).
