# 0066 — A team toward one objective: small plans, handoffs, progress, timing, no change-size limit

Status: accepted. Changes section 6.3 (adds ENV, NP and NP2), section 8 (the wrap-up turn), section 8.3 (handoffs,
the team, what changed), section 10.4 and 11 (what the supervisor may do in each mode), section 11.1 and 11.2 (the
small-issue path of a playbook), section 13 (the Timing tab and `GET /api/work-items/:id/timing`) and section 16
(`checks.max_diff_lines` is gone). Supersedes 0065.

## Problem

Small issues of a live project (#6 and #21, as reported) took hours. Their ledgers were not on the development host;
the run records that were (wildcode GH #132: a style change and one new section, planned as a spec, a restyle, a
section, tests, an evidence matrix, a final report and a reviewer sign-off over several replans) and the code show
where the time goes:

1. **Plans as long as the playbook, whatever the size.** Every `bug` and `feature` playbook requires a tester and a
   reviewer, `bug` a reproduce task first, and readiness below 4 an analyst spec; with the checker on, the merged work
   is checked once more. A one-file fix became spec → reproduce → fix → test → review → checker: six agents, each
   reading the repository and running the whole test suite again.
2. **The supervisor investigated.** It ran as a read-only Claude Code session with `Bash`, `Task` (subagents) and the
   web in every mode. Planning was told to "read the code the issue is about", and a `decide` or `recover` run often
   re-ran the tests and re-read the change the agent had just reported on, instead of judging from the facts. Jev's
   answers were in its briefing as bare numbers, without the criterion or the agent's evidence.
3. **Results were not handed on.** A task that built on another got its one-paragraph summary and its file list,
   nothing of its evidence, the commands it ran, or the checks the factory itself ran and passed on that work. No agent
   saw the plan's summary, its decisions, or who owned what. The checker was told to run the project's checks again
   on a commit the integration step had just checked. So testers, reviewers and the checker verified everything again.
4. **No-progress loops went unnoticed.** An agent that had met its criteria kept investigating until its time ran
   out; a timeout then threw the whole session away (R2: a fresh retry). A rework round that ended exactly where the
   last one did (the same files, the same failures) went round again, as often as the budget allowed (0063 removed the
   counts and nothing replaced them). A check that could not run on the host at all (`command not found`) was reworked
   as if the agent had broken it.
5. **Stale configuration drove the work.** A failure caused by a setting (a refused tool, a check that was later
   removed, the change-size limit) stayed in the next round's feedback after a person changed the setting.
6. **Time was not visible.** The run page showed a run's minutes in its Do phase and nothing else: not planning, the
   queue, checks, decisions, retries, waiting on people, or the total.

And `checks.max_diff_lines` (0065) still failed large but correct changes in projects whose settings named a number.

## Decision

### The change-size limit is gone

- There is no `diff_size` check and no `checks.max_diff_lines`. An older value in `factory.yaml` or the stored
  settings loads and is dropped. Settings no longer show "Change size".
- Stored `diff_size` results stay as history: migration 0008 marks them `required: false, retired: true`, and every
  reader skips them (Act, `/factory approve`, rework feedback, escalation comments, findings, the run page).
- At boot, a work item escalated only by it (each escalated task's latest run succeeded, its only failed required
  check was `diff_size`, and the escalation does not wait for a person for its own reason) goes back to work, and Act
  decides those tasks again on the runs they have (`escalation.obsolete`, a new work item and task event). Nothing
  reruns.
- Jev's `check.acceptance` still gets the diff stat, computed directly.

### Small issues get small plans

A playbook has a `small` path: for triage sizes `XS` and `S`, not high risk, with the checker on, its required roles
and order rules do not apply and a plan has at most `small.max_tasks` (2) tasks. The supervisor's briefing names the
path (`## Small issue`), e.g. for a bug "one developer task that first writes a test showing the bug fails, then fixes
the code". The checker verifies the merged work. Plan validation rejects a longer plan with that reason.

### The supervisor coordinates; Jev judges first; agents investigate

- Every supervisor run is scoped in code (`runRole` `scope`): `judge` (decide, recover, triage, learn, and answering
  for Jev) reads files only (no `Bash`, `Task`, `Agent`, `WebFetch`, `WebSearch`); `plan` reads and searches files and
  the web but runs no commands and starts no subagents. Role-configured rules for those tools are dropped for the run.
- Planning opens only the few files the issue, the triage or the repository map point to, and puts what it learned in
  the goals. Its rules say to plan each fact to be established once.
- The decide and recover briefings put each criterion, Jev's probability and the agent's evidence on one line, and
  their rules say: decide from the facts, do not re-run checks or re-investigate; missing evidence is a rework that
  says what to prove; a problem with settings, tools, permissions or the plan is a replan or an escalation, not a
  rework.
- Routing is unchanged: Jev answers every checkpoint first, and the supervisor decides only in the band below the
  auto threshold (R8, 0013), when a failure class is unclear (R7 → R14), or when Jev fails (fallback).

### Handoffs

- A task that builds on another gets its handoff: the summary, files, the evidence per criterion, the commands it ran
  with their exit codes, its risks, and the factory's own checks that passed on its accepted cycle, with the rule:
  build on it; do not re-run, re-review or re-investigate it unless your change touches it or you see it contradicted.
- Every task sees the team: the plan's summary and assumptions, and every task with its role and state, its own
  marked.
- The checker gets each task's evidence, and, when the integration checks ran on exactly the commit it checks and
  passed, that list with "do not run them again": it checks what they do not cover. A later checker round checks the
  fixes and what they could affect; what it verified before and no fix touched stays verified.
- A writing agent's steps end with: once every criterion is met and the checks pass, stop and report.

### Progress

- **Wrap-up turn (section 8).** Each run keeps a fifth of its time limit, one to five minutes, for a wrap-up (none
  under three minutes). The work turn ends at the rest of the limit, or earlier when the run has changed files, every
  project check command passed on its latest change, and it then made 20 more tool calls without changing a file.
  The adapter then resumes the session with "Stop working now … return your report from what you have": the work is
  reported instead of discarded. Without an answer the run times out as before. `run.finished` carries `wrap_up`.
- **NP.** Act fingerprints where each round ended: the task's committed tree, its failing required checks, its
  criteria below the auto threshold, its report status and verdict, stored on the `decision.created` event. When the
  previous decision was a rework or retry, this round ends with the same fingerprint, and the rules would start the
  same kind of round again, NP sends it to the supervisor's recovery (R14) instead. Jev is asked first as always: a
  confident `wrong_plan` still replans, work that passes is still accepted, and only an identical round is stopped. The
  supervisor's briefing names the standstill; its rework is the way out once. When that round ends the same way
  again, **NP2** waits for a person.
- **ENV.** A required check that exited 127 or 126 (its command was not found or not executable) waits for a person,
  with the command named: the host or the check settings are the owner, not the agent.

### Configuration changes reach running work

- `project.settings` (saved settings), `role.published` (new, on publishing a role version) and `role.tool_allowed`
  events since a task's last decision are listed in its next round's briefing (`## Changed since your last round`),
  with the rule that failures and notes that came from the old settings no longer apply.
- A failed check that the project no longer runs is left out of rework feedback.

### Timing

`GET /api/work-items/:id/timing` computes, from the work item's transitions and runs: the total (to a terminal state or
now), time per PDCA phase (Plan: received, triaging, planning, replanning; Do: in progress; Check: accepting; Act:
awaiting approval, escalated; Wait: needs info, awaiting a person, paused), time waiting on people, every task's time
per cycle (waiting on dependencies, queued, Do, Check, Act), every attempt (run) with its status, duration and
whether it was wrapped up, the item's own runs (plans, decisions, the checker) and the agent time added up. The run
page has a **Timing** tab. Migration 0008 indexes events by work item.

## Consequences

- A small issue is usually two runs (the fix and the checker) instead of five or six. A small change the checker finds
  wrong is reopened as before (0029).
- A supervisor that needs a fact from a command cannot run it; since docs/decisions/0067 it asks an agent to.
- An agent stopped by the progress monitor reports with what it has; a criterion it had not proven is reported not
  met, and Act decides as usual.
- NP2 and ENV wait for a person, like R1 and R15. Neither is a count: NP needs a round that changed nothing at all.
- Projects relying on `max_diff_lines` to keep changes small no longer have it; review and the checker remain.
