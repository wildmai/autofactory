# 0060 — Phase 2: lanes, watchers, a quiet tracker, project conversation, identities, backups

Status: accepted. Phase 2 of 0059. Extends sections 6.1 (one work item event, `wait.expired`), 7.4 (plan and phase
comments), 7.6 (pull requests), 15 (watchers and backups) and 16 (configuration).

## 1. A lane per project (efficient)

One instance serves every project (0057), but the checker, clarify (`analyst`), integration and Act queues ran one or
two jobs at a time for all of them: one project's 20-minute check held up every other project's.

These queues now run several jobs at once, and each project has a lane that holds at most its share
(`apps/orchestrator/src/jobs/lanes.ts`):

| Queue | Jobs at once | Per project |
| --- | --- | --- |
| `checker` | 6 | 1 |
| `analyst` | 6 | 2 |
| `integrate` | 6 | 1 |
| `act` | 8 | 3 |

Correctness never depended on the old limits: git commands in a project's clone run one at a time already (0033),
and checker and clarify runs use their own worktree or none. One checker per project still avoids two app servers
fighting over a port. The lanes are in process, as one worker process per database is assumed until phase 3.

## 2. A quiet tracker (proactive, quiet when nothing is needed)

A comment notifies everyone watching the issue; an edit notifies nobody. The factory posted a comment per task, cycle
and phase on every sub-issue.

- `sync.phase_comments` now defaults to **false**. The plan comment (`sync.plan_comment`, default true, split out of
  `phase_comments`, which used to gate both) is edited in place as tasks move, and shows where each unfinished task
  stands (`running`, `rework · cycle 2`, `escalated`).
- A new plan version is a message to people (`plan-comment`, forwarded to Feishu with `forward: all`); a progress
  edit is not (`plan-progress`), so chat gets the plan once per version, not once per checkbox.
- Projects that want the old behavior set `phase_comments: true`.

## 3. Watchers (proactive)

Event sources the factory did not watch, each acting by itself and staying quiet otherwise
(`apps/orchestrator/src/watchers.ts`). Reminders and follow-ups run on a watch loop once a minute; the pull request
watcher runs wherever the poll and the webhooks read the PR.

### 3.1 The factory's pull request

`policies.watch_pull_requests` (default true). The pull request poll and webhooks (0050–0052) already read the
factory's PR. `getPullRequest` now also returns the head commit, the CI rollup (`passing`, `failing` with each failed
check and its link, `pending`, `none`) and whether GitHub can merge it (`mergeable`, `conflicting`, `behind`,
`unknown`), from the same `gh pr view` call. For an item awaiting approval, after reviews that request changes (0051):

- **CI fails** on the head commit: a replan by the factory itself, with the failing checks as the note ("do not skip
  or delete a failing test"), and a comment saying so. Once per head commit (the command's source is
  `ci:<pr>:<sha>`), and at most twice per item: after that the factory says once per head that it leaves the PR to
  a person. The factory's own replan does not count against earned autonomy (0050: `by: factory`) and is not learnt
  as a preference (0048).
- **Behind or conflicting** with the default branch: a `pr-refresh` job (in the project's `integrate` lane, as it
  uses the item's merge worktree) merges the default branch into the integration branch and runs the project's
  required checks on the result. If the merge is clean and the checks pass, it pushes and says so on the issue. If
  the merge conflicts, or a check fails, it pushes nothing, resets the branch, opens an attention item and tells
  people which files conflict or which check failed. A person resolves a conflict on the branch: a replanned task
  that merged the default branch itself would carry every file the default branch changed in its diff and fail its
  path checks, so the factory does not replan conflicts by itself. Once per head and base commit (`pr.refreshed`).

### 3.2 People who do not answer

`policies.reminders: { after_hours: 24, max: 2, proceed_without_answer: true }`. An item waiting on a person
(`needs_info`, `awaiting_human`, `awaiting_approval`, `escalated`) gets a reminder on every channel after
`after_hours` in that state with no message from anyone (a message on the item starts the clock again), then again
every `after_hours`, at most `max` times (`reminder.sent`). `after_hours: 0` turns reminders off.

After the last reminder and another `after_hours`, a `needs_info` item proceeds with `proceed_without_answer`: the
engine event **`wait.expired`** (section 6.1: `needs_info` → `triaging`, re-run triage) counts as the one answered
round (0018), so triage plans with best practice and lists its assumptions instead of asking again. The last
reminder says so beforehand. Nothing else proceeds by itself: approval and escalations wait for a person.

### 3.3 Follow-ups

`policies.propose_follow_ups` (default **false**: it opens issues by itself, like `watch_default_branch`). When an item
reaches approval (or the factory merged it in the last day), the `follow_ups` its accepted tasks reported and the
minor findings left open become one issue labelled `factory:proposed`, without the trigger label, linking the item.
Adding the trigger label starts it. One per item (`follow_ups.checked`, outbox key `<item>:proposal`).

## 4. Conversation without a work item (continuous)

A top-level message that names no item (0059) was always a request for work. Now the liaison reads it first, in
project mode (`Mode: project`): the project's open items with their state and what each waits on, the last week's
finished items, today's spend against the cap, the earlier exchanges that named no item (on every channel) and the
preferences. It answers ("what are you working on?", "what is waiting on me?") or returns `action: request` with the
issue in `note` (the title on the first line), which opens the issue as before (`issue.requested`, the trigger label,
the `kind=channel` marker). The `interaction` contract's `action` gains `request`. Other actions need an item: the
reply asks the person to name it. In item mode `request` is refused the same way (new work is asked for in a new
message).

- Feishu: a top-level message to the bot from someone on the allowed list. The answer is a reply in the message's
  thread, and a reply in that thread continues the exchange. When the message becomes an issue, the item takes the
  thread, as before. `channels.feishu.intake: false` still lets people ask; the liaison then answers but opens nothing.
- Console: **Ask the factory** on the Monitor, with the recent exchanges (`GET`/`POST /api/projects/:id/conversation`,
  `/messages`). A request opens the issue when the project has a tracker binding.
- Channels gain `answer()`: the reply to a message that named no item, where it was written. The ledger keeps these
  rows with no work item; a message that became an issue moves to that item's conversation.
- A project-mode run has no `runs` row (runs belong to a work item). Like role test runs, its cost is a
  `conversation.run` event counted in the day's spend; the run's cap is the role's and what the day has left.

## 5. One person, every channel (continuous)

`people` in the project's settings (Settings → People) links a person's identities:

```yaml
people:
  - { name: Alice, github: alice, linear: Alice Wong, feishu: ou_xxx }
```

`github` is the login and `linear` the display name (what each tracker gives as a comment's author), both matched
without case; `feishu` is the open_id. A message is recorded under the person's name in the ledger, so the
conversation, the console and the liaison show one name whichever channel they wrote on, and briefings show an issue
comment's author as `Alice (@alice)`. Permissions do not change: the login stays the command's actor, and write access
on the tracker and `channels.feishu.allowed` still decide who may command the factory.

## 6. Backups (enduring)

The embedded Postgres package ships `initdb`, `pg_ctl` and `postgres`, but no `pg_dump`. So the factory writes its own
logical backup (`packages/db/src/backup.ts`): one repeatable-read snapshot of every table in the public schema, as
gzipped JSON lines (a header with the migration count and the tables, each table's rows, an end line that proves the
file is whole). It needs no binaries and works the same on an external database.

- `factory backup` writes `<home>/backups/factory-<date>-<time>.ndjson.gz` and keeps the newest 7. It uses the
  running embedded database, or starts it for the backup and stops it after.
- `factory start` with the embedded database takes one every night at 03:30 local time (an external database is its
  operator's to back up).
- `factory restore <file>` refuses while a factory answers on its port, asks first (or `--yes`), runs the migrations,
  then replaces every row in one transaction and moves the sequences past the restored ids. The backup's migration
  count must match the database's: a backup goes back with the factory version that wrote it.
- The job queue (the `pgboss` schema) is not kept: boot recovery queues what open work needs (section 6.4).
