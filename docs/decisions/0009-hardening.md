# 0009 — Hardening: internal jobs, notifications, containers (M6)

Status: accepted (M6); container authentication and default network superseded by 0010

## Internal jobs are built-in schedules

Section 15's harness health (hourly), workspace cleanup (03:00), Jev calibration (04:00) and role retro (Monday
09:00) are rows in `schedules` named `factory:*` with playbook `internal:<job>`, synced for every project next to
its own schedules. `schedulesJob` claims them like any schedule (atomic `next_run_at` update) but queues a
`maintenance` job instead of opening an issue. Project schedules may not use the `factory:` prefix. Times are in
the project timezone. A failing plumbing job opens one `factory:internal` issue per job and day.

## Harness health

The job re-reads `--version` of both CLIs (the boot check, repeated hourly), and records `harness.health` only when
a harness changes state. A pinned harness that is missing or at another version (unless `allow_unpinned`) appears in
`/api/attention` as `kind: harness` and gets an internal issue; new runs on it already wait (`harnessAvailable`). A
harness that is neither installed nor pinned is a choice, not a failure. No auth probe runs: a real ping costs a
model call; a failed sign-in shows up as a failed run instead.

The same job checks the pinned Jev model (decision 0008). A model that is not served makes judgments use the
supervisor fallback until a later check passes; an unreachable Jev changes nothing (calls fall back one by one).
The judgment service cache is keyed by the project's Jev settings, so Settings changes take effect at once.

## Calibration outcomes

`judgments.outcome` is `{ settled, correct, overridden, reason }`, filled once the work item is terminal:

- `intake.triage`: a later accepted `/factory type` is an override (correct only if it names the predicted kind);
  otherwise correct when the item ended `done`, unknown when it was rejected or cancelled.
- `check.acceptance`: predicted "met" when every criterion leans yes; correct when that matches whether the task was
  finally accepted (with the item done). A human Act decision on the task is an override.
- `act.failure_class` and others: correct when the task was accepted in the end, wrong when it escalated or failed;
  a human Act decision is an override.

Reopened issues and reverted PRs are not tracked yet: there is no reopen or revert event in the ledger. The weekly
report buckets judgments by their top probability (`max(p, 1 − p)` for noul) and suggests raising `auto` by 0.05
when fewer than 90% of auto-routed judgments (n ≥ 5) were right. It never changes thresholds.

## Role retro

Roles with at least 5 tasks settled in 7 days and at least one rework or unfinished task get one supervisor run
(read-only, in a throwaway clone, task text fenced with a nonce) that returns `{ summary, changes, prompt, note }`.
A changed prompt becomes a draft version created by `retro` plus one internal issue. A role with an open draft is
skipped. Retro and role test-run costs are events (`role.retro`, `role.test_run`) and count toward the daily cap.

## Notifications

`notifications.email_on_escalation` and `notify_on_approval_waiting` queue a `notify` job in the same transaction as
the attention event. Delivery goes to `FACTORY_NOTIFY_WEBHOOK` (JSON with a Slack-compatible `text`) and/or email
via `FACTORY_SMTP_URL` to `FACTORY_NOTIFY_EMAIL`; with neither set nothing is sent. `notification.sent` records it.

## Triage comment

Scenario 3 asks for the triage result as a comment. The picked-up comment is linked (`status_comment`) and edited
in place after routing with kind, readiness, size, risk and route (new `triaged` comment effect).

## Containers

`workspace: container` wraps the CLI in `docker run` (or `FACTORY_CONTAINER_RUNTIME`) with the image
`FACTORY_RUNNER_IMAGE`: read-only root, `/tmp` tmpfs, `--cap-drop ALL`, `no-new-privileges`, the host uid/gid, and
only the worktree, the run directory and the repository's git directory mounted (same paths, so argv is unchanged).
Environment values are passed by name, never in argv. Without an image configured the run fails with a clear error.

Deviation: section 14 says the egress allowlist is "package registries only". The CLIs must reach their own model
APIs, so `docker/egress/squid.conf` also allows `api.anthropic.com` and `api.openai.com`/`chatgpt.com`. Container runs
authenticate with `ANTHROPIC_API_KEY` / `CODEX_API_KEY` from the environment, since the host's CLI login does not
reach the container. Docker is not installed on the build host; the wrapping is tested with a stand-in runtime.
