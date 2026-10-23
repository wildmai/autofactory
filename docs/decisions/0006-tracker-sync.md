# 0006 — Tracker sync details (M3)

Status: accepted (M3)

## Where comments go

- The plan comment (7.4 "phase comment with a task checklist") is one comment on the parent issue, linked as
  `plan_comment` to the work item and edited in place: tasks tick as they are accepted and a replan rewrites it
  (v2, v3, ...). Sub-issue references in it resolve through `{{link:task:<id>:external_number}}` placeholders, so
  the outbox sends it only after the sub-issues exist.
- PDCA phase comments (do, check, act) go on the task's sub-issue when `sync.subissues_for_tasks` is on, otherwise
  on the parent. Each is linked as `phase_comment` with a stable id derived from (task, cycle, phase). The `do`
  comment is written when the task starts; `check` lists the checks and acceptance probabilities; `act` the
  decision and rule. A new cycle also updates the sub-issue's `factory:cycle/<n>` label.

## Sub-issues and milestone

- Sub-issues are created in plan order with `Blocked by #N` text (GitHub) or `relation.blocks` (Linear). They
  close as completed when their task is accepted, and as not planned when it fails, is cancelled or superseded,
  or when the work item settles. Ops that reference a task's sub-issue are only enqueued when its `issue.create`
  was, so a missing link can never block the outbox queue.
- One milestone per work item (`<key> · <title>`) linked as `milestone`; a replan updates its due date and issues.
  Linear gets `cycle.assign` instead (applied in M4).

## Ownership (7.6)

- A difference between the parent's `factory:` labels and the labels the factory would set is a person's edit
  unless a factory labels write is still queued or the observed set equals one of the factory's last five writes
  (an issue snapshot older than our write). The edit is reverted and a comment names the command to use.
- Polling (`gh issue list --label factory --state open`) does not see label edits on items or closed
  sub-issues, so reconcile also re-reads every open work item's issue and every unfinished task's sub-issue.
  Events are deduplicated by `updatedAt` as before.
- A sub-issue closed by hand cancels the task (`cancel`), escalates the work item (`task.escalated`) and posts an
  escalation comment, in one transaction.

## Scheduled jobs and internal issues

- `config.schedules` is mirrored into the `schedules` table on project create/update and at boot (upsert by name,
  removed ones disabled). A loop every 30 s claims due rows (`next_run_at` compare-and-set) and enqueues
  `issue.create` with the trigger label, `factory:scheduled` and a first-line marker
  `kind=scheduled schedule=<id> playbook=<p>`. The issue is always opened, even with
  `sync.scheduled_jobs_as_issues: false`: a work item needs an issue (section 15, "a tracked issue and a normal
  work item run").
- Intake trusts that marker only on issues authored by the bot login. Such items get kind `scheduled`, skip the
  `intake.triage` question, and plan with the schedule's playbook (kept in `work_items.triage.playbook`). The
  outbox sender ingests the issue right after creating it, so the run does not wait for the next poll. The issue
  closes when the work item settles.
- Internal issues (`factory:internal`, in `bindings.internal`): the daily budget cap opens one per project day.
  Retro and calibration reports, which also file internal issues, arrive with M6.
