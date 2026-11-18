# 0084 — How loud the factory is, and proactive features that keep their place only while people want them

Status: accepted; amended by 0086. Adds `GET /api/projects/:id/noise`, a "How loud" card on the Monitor, the `proactive.quieted` and
`proactive.resumed` events, and a marker on follow-up proposals (section 7.4). Prompted by Anthropic's "Building
always-on agents" (November 2026): start quiet, measure how often the agent's messages are wanted, and tune its
proactivity on that evidence rather than by feel.

## Problem

0060 made the factory quieter by judgment (one reply per conversation, reminders that stop, proposals behind a
setting), and nothing measured whether it worked. Two features open issues nobody asked for:
`policies.propose_follow_ups` (0060) and `policies.watch_default_branch` (0051). Once on, they keep opening issues
whether or not anyone takes them up, so an ignored feature turns into noise and people learn to skim the factory's
issues, including the ones that matter.

## Decision

1. **Measure from what is recorded.** For a project and the last N days (default 7):
   - *Messages*: comments and issues the factory wrote (sent outbox rows, each key once; a person's chat message
     mirrored to the issue is theirs and not counted) and chat messages it sent; the work items they were about, and
     messages per item.
   - *Asks*: each time an item needed a person (`attention.changed` opening), and how many a person answered (a reply
     or a command on the item) within 24 hours.
   - *Reminders*: sent, and answered the same way.
   - *Proactive features*: what became of their issues (below).
   `GET /api/projects/:id/noise?days=` returns it; the Monitor shows it as a "How loud" card.
2. **What a proactive issue's outcome is.**
   - A follow-up proposal is *wanted* once someone starts work on it (a work item exists for it: its body carries the
     new `kind=proposal from=<item>` marker, or it has the proposal's title), and *unwanted* after 14 days without.
   - A default-branch bug is worked at once (it carries the trigger label), so it is *wanted* when fixed and
     *unwanted* when a person rejects or cancels the item. A failed attempt says nothing about whether it was wanted.
3. **Keep the place only while wanted.** As with merging (0050: opted into, then kept only on a good record), a
   proactive feature that is on goes quiet when its newest three settled issues were all unwanted: it opens no more
   issues, records `proactive.quieted` once, and the card says so, with Resume. Resume (`proactive.resumed`) starts its
   record over. A wanted issue in the newest three keeps it going; issues still open do not count either way.
   Turning a feature on stays the operator's choice: the factory never turns one on by itself, because a feature
   that is off produces no record to earn on, and opening issues nobody enabled is the noise this decision is about.

## Consequences

- No new tables: the report reads the outbox, channel messages, events and work items. Outbox rows are kept, so the
  window can grow without losing history; the ledger pruning of 0077 keeps these event types.
- The bench (tools/bench) already reports the factory's comments and the human touches per task; it is unchanged.
- Tests: orchestrator noise (messages, asks answered within a day, reminders; the outcomes of both features; quiet
  after three unwanted, a wanted one or a resume ends it), watchers and main-health (the proposal's marker; a quiet
  feature opens nothing and is checked once), console API (the report and Resume).
