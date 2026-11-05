# 0059 — Two layers, events, people first, and a watchdog

Status: accepted. Phase 1 is built with this record; phases 2 and 3 are the plan. Extends sections 3 (architecture),
6.4 (recovery), 7.4 (outbox), 7.5 (commands), 9 (roles) and 12 (a new contract, `interaction`). Builds on 0054 and
0058.

## Problem

The factory should feel like one agent that is always there:

- **Continuous.** People talk to it where they work (Feishu, issue and pull request comments, the console) and never
  wonder which session knows what. Plan A agreed in Feishu and changed to Plan B in a pull request comment changes
  what the factory does.
- **Efficient.** It answers quickly, runs many tasks in parallel, and takes the next instruction while work runs.
- **Proactive.** It watches events and moves work forward by itself, and stays quiet when nothing needs doing.
- **Enduring.** It is always online, attached to the real repositories and tools, and recovers from faults by itself.

Against that, the factory had:

- one layer: a person's free-text message counted only while the item was in `needs_info`. Anywhere else it was stored
  and ignored without a word. Only exact `/factory` commands steered running work;
- every top-level message to the Feishu bot opened a new issue, so "how is #12 going?" became an issue;
- tracker writes marked `dead` after about four minutes of failures, never retried again;
- an embedded Postgres that nothing restarted, and a process that kept running when its database was gone, so the
  service manager never restarted it.

## Decision

Four principles, one per goal, each mapped onto the code.

### 1. Two layers: continuity in front, concurrency behind

```
 people ── Feishu · issue / PR comments · console ──────────────── channel adapters (0058)
                │                                   ▲
 ┌──────────────▼───────────── interaction layer ───┴───────────────────────────────┐
 │ one voice for every channel: record the message, run /factory commands at once,  │
 │ give free text to the liaison (a short read-only run on its own `interact` lane), │
 │ apply what it decides through the same commands, answer where the person wrote    │
 └──────────────┬───────────────────────────────────▲───────────────────────────────┘
        actions │ replan · pause · resume · stop ·  │ message.posted
                │ approve · retry · type            │
 ┌──────────────▼─────────────── execution layer ───┴───────────────────────────────┐
 │ engine state machines, supervisor, workers, checker: long runs, in parallel      │
 └──────────────────────────────────────────────────────────────────────────────────┘
```

- **Continuity lives in the ledger, not in an agent session.** Every liaison run starts fresh from the item's state,
  plan, tasks, decisions, the whole conversation on every channel (0058) and the project's preferences (0048). No
  session has to remember anything, so Plan B in a PR comment is read against Plan A in Feishu automatically.
- **The interaction layer never waits for the execution layer.** It has its own queue (`interact`) and short runs (the
  seed `liaison` role: read-only, 12 turns, 3 minutes, $0.30). A replan stops the running agents (7.5) and the reply
  goes out without waiting for the new plan.
- **No LLM decides a state.** The liaison returns an `interaction` (below); code applies its `action` with
  `applyCommand`, so the person's own permission applies and the engine's rules decide. A refused action is said in
  the reply.

### 2. Events drive the factory

Every fact is an `events` row, and every external effect is a job or an outbox row (section 3). Being proactive
means turning more of the environment into events and handling them, while a "worth acting on" rule keeps it quiet:

- now: issues, comments, pull request merges, closes and reviews (0050–0052), a red default branch (0051), schedules
  and maintenance (section 15), conversation events (0058), and `message.answered` (below);
- phase 2: a pull request's CI turning red or its branch conflicting (rework without being asked); people not
  answering (a reminder on the channel they use, then going ahead with stated assumptions or closing); follow-ups
  that workers report (`follow_ups`, plan risks, unrouted findings) proposed as issues without the trigger label.

### 3. People first

- Anyone who may command the factory can write in plain words, anywhere; `/factory` commands stay as exact
  shortcuts. Messages from other people are recorded but never acted on or answered (they cannot spend the
  project's budget).
- Every message addressed to the factory gets an answer in the same conversation; a message between people gets
  none (the liaison returns no reply).
- A top-level Feishu message that names an open item (`#12`, `GH #12`, `STO-91`) is a message to that item, not a new
  issue. Only a message that names none is a request for work.

### 4. Computation, state and environment apart, under a watchdog

- **State** is only in Postgres: work items, tasks, the ledger, the outbox, the queue. Nothing else needs to survive.
- **Computation** is processes that can die at any moment and resume from state: boot recovery (6.4), stalled-work
  resume (0033), outbox retries.
- **Environment** is what a host provides: the repository clone and worktrees, the agent CLIs and their logins. It is
  rebuilt from git and the state.
- **The watchdog** probes each part and heals it, or gives up loudly so a supervisor one level up can:

  | Probe | Heal | When healing fails |
  | --- | --- | --- |
  | Database (`select 1` every 15 s) | `factory start`'s embedded Postgres is started again | after 2 minutes down, the process exits so the service manager restarts it |
  | Outbox | a write failing on the network, a 5xx, 408 or 429 keeps its place and is retried every 10 minutes for about a day, with one attention item while it does; dead writes come back when the binding verifies again (a new token) or from Retry in the console | dead after about a day of outage, or after 8 refused requests (other 4xx), as before |
  | Feishu consumer | restarted with backoff (0054) | logged |
  | Stalled work | resumed every poll (0033) | escalated after 3 resumes |

  Every heal and recovery is a `watchdog.healed` or `watchdog.recovered` event on each project's stream (when the
  database is up to take it), and every probe failure a log line.

### The `interaction` contract (section 12)

```json
{
  "reply": "string or null: the answer to post, or null when the message is not for the factory",
  "action": "none | replan | pause | resume | stop | approve | retry | type",
  "note": "string or null: for replan, what the new plan must change; for type, the kind"
}
```

All three properties are required (strict mode). `interaction.schema.json` joins the contracts.

## Phases

1. **Built with this record.** The interaction layer for work items: the `liaison` role, the `interaction` contract,
   the `interact` queue, answers on every channel, top-level Feishu messages routed to the item they name. The
   watchdog: database probe and restart, outbox retries for 24 hours and Retry in the console.
2. **Next.** Project-level conversation (questions that name no item, "what are you working on?"); the event
   watchers above; one status comment edited in place instead of phase comments; a lane per project for the checker,
   clarify and integration queues, so one project's 20-minute check does not hold up another's; people's
   identities linked across channels; backups.
3. **Across devices.** Several orchestrator nodes on one Postgres. pg-boss already distributes jobs; boot recovery
   must stop assuming one worker per database, so runs get leases with heartbeats that another node takes over.
   Hosts register as runners with what they provide (OS, CLIs, logins); task branches are pushed so a task can move
   to another host. `factory service` for launchd (macOS) and Windows, next to systemd.

## Consequences

- A free-text reply costs one short liaison run. Only people who may command the factory trigger one.
- The engine is unchanged: the interaction layer uses the same commands as people do (7.5).
- A comment addressed to someone else gets no answer. When the liaison is unsure, it answers.
- With an external database, healing a database outage is the database's job; the factory only exits so it comes
  back clean.
