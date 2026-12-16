# Progress

## M0 — Foundations and contract tests

Plan: monorepo scaffold, Postgres + Drizzle schema (section 5) with up/down migrations, pino + Fastify health route,
contracts package (section 12) with generated types and strict-mode checks, harness adapters for Claude Code and
Codex with the fake harness, live contract tests gated by `FACTORY_LIVE_TESTS=1`.

Status: done.

- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`: green.
- `pnpm test:live`: Claude Code contract green against 2.1.309; Codex, gh, Linear and Jev skipped (not installed /
  no credentials) — see docs/decisions/0001-harness-contracts.md.
- Findings: Claude Code rejects the `$schema` meta-URI in `--json-schema` (stripped by the adapter);
  `--max-budget-usd` added as a second cost guard.

## M1 — Walking skeleton (GitHub, one role)

Plan: GitHub binding with verification, reconcile polling, trigger policy and work item creation; the
work item and task state machines and Act rules wired through a transactional engine; one fixed plan (a single
`backend` task) run by Claude Code in a git worktree; deterministic checks; merge into `factory/<key>`; push;
PR; outbox with `comment.upsert` and `pr.upsert`; restart recovery.

Status: done in fake mode.

- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (204 tests) and `pnpm e2e:fake` green.
- `e2e/fake/m1-walking-skeleton.test.ts`: a labelled issue in the fake tracker becomes a work item, runs
  triage → plan → worktree run → checks → R5 accept → merge → integration push → PR, with exactly two comments
  (picked up, ready for review with the PR URL); an unlabelled issue is ignored. A second test stops the
  orchestrator mid-run, starts a new one, and the item finishes (R2 retry, then R5 accept).
- Live acceptance (sandbox repo) not run: no GitHub token on the build host.
- Built ahead of schedule because they are pure code: all of section 6 (both state machines, R1–R13),
  plan validation (11.1), playbooks, briefing compiler and caps. M2 wires Jev and the supervisor into them.
- Decisions: 0003 (task branches are `factory/tasks/<key>/<task>`; git cannot hold `factory/<key>/<task>`
  next to `factory/<key>`), 0004 (engine gaps).

## M2 — Triage, supervisor and PDCA

Plan: Jev client, catalog, state builders, routing, cache and supervisor fallback for `intake.triage`,
`check.acceptance` and `act.failure_class`; supervisor `plan`, `replan`, `decide` and `triage` runs with
ledger-compiled briefings (40K cap) and plan validation with one repair turn; Act rules R1–R13 driven by real
judgments; playbooks for feature, bug and question; fake Jev for tests.

Status: done in fake mode.

- `pnpm lint`, `pnpm typecheck`, `pnpm test` (228 tests) and `pnpm e2e:fake` (9 tests) green.
- `e2e/fake/m2-pdca.test.ts` (fake Jev in-process, supervisor and workers through the fake harness, reviewer on
  the Codex fake): accept on cycle 1 (R5 ×3, ready PR); rework then accept (R9 then R5); wrong plan then replan
  (R10, plan v2 replaces v1); low confidence then human (awaiting_human, `/factory type bug` refused for a
  non-writer and applied for a writer, console `stop`); supervisor-band triage into the question playbook
  (answer comment, no PR); low readiness → analyst clarify questions → reply → triage again; budget exceeded
  (R1, `factory:blocked`, escalation comment).
- Table-driven tests cover every 6.1/6.2 transition and R1–R13 (`packages/engine/test`).
- Comment and console commands (7.5, 13.2) built early for the human-routing scenario.
- Live Jev not run: no Jev key on the build host.
- Decisions: 0005 (question playbook ends with `answer.posted`; supervisor fallback when no Jev key; analyst
  clarify runs; commands in M2).

## M3 — Tracker as project management

Plan: sub-issues per task with labels and blocked-by text; plan comment and per-phase comments edited in place;
milestone from estimates; board status mirroring; comment commands with permission checks; ownership and revert
rules; scheduled jobs and internal issues.

Status: done in fake mode.

- `pnpm lint`, `pnpm typecheck`, `pnpm test` (233 tests) and `pnpm e2e:fake` (13 tests) green.
- `e2e/fake/m3-tracker.test.ts`: a feature run shows three sub-issues (labels, `Blocked by #N`, closed on
  accept), one milestone with a due date holding parent and sub-issues, one plan comment ticked to completion,
  do/check/act comments on each sub-issue and board statuses Todo → In progress → In review; a hand edit of
  `factory:kind/*` is reverted with a comment; `/factory approve` finishes. `/factory pause`, `resume`, `replan`
  and `stop` from comments work (replan moves the same milestone; stop closes all six sub-issues). Closing a
  sub-issue by hand stops its task and escalates the item. A schedule opens a bot issue, runs `deps-update`
  without triage and closes the issue when approved.
- Live acceptance (sandbox repo) not run: no GitHub token on the build host.
- Decisions: 0006 (where comments go, sub-issue and milestone rules, ownership detection, schedules).

## M4 — Multi-agent, Codex and Linear

Plan: parallel tasks within the per-item limit with merge-on-accept; Codex workers with a per-run `CODEX_HOME`;
reviewer on the other harness; Linear binding, webhooks, child issues, relations, cycles and commands.

Status: done in fake mode.

- `pnpm lint`, `pnpm typecheck`, `pnpm test` (247 tests) and `pnpm e2e:fake` (15 tests) green.
- `e2e/fake/m4-multi-agent.test.ts`: architect contract → frontend (Codex) and backend (Claude Code) running at
  the same time (overlapping run intervals) → tester → reviewer on Codex; everything merges into `factory/<key>`.
  The same scenario passes from a Linear issue (`FAKE-1`): child issues, eight `blocks` relations, a cycle
  assignment, no milestone, no PR (no GitHub bound; the approval comment names the branch) and `/factory approve`
  from a Linear comment.
- `LinearClient` (GraphQL, injectable transport) with unit tests; `/webhooks/linear` with signature, 60 s window
  and delivery-id dedupe.
- Live Linear and Codex not run: no Linear key and no `codex` on the build host. Linear field names are from the
  public schema until the live introspection test runs (decision 0007).
- Decisions: 0007 (Linear details, GitHub as code host, harness choice, task order).

## M5 — Console

Plan: the four screens (Monitor, Run detail, Agent roles, Settings) in React + TanStack Router/Query against the
real API and SSE; role drafts, test runs and publish; settings with live verification.

Status: done in fake mode.

- `pnpm lint`, `pnpm typecheck` (console included), `pnpm test` (252 tests), `pnpm e2e:fake` (15 tests) and
  `pnpm e2e:console` (4 Playwright tests) green.
- `e2e/console/console.spec.ts`: sign in with the admin token; open an issue and watch its card move from Do to
  Act on the Monitor with no reload (SSE invalidation), open the run (tasks, checks), approve from the attention
  queue and see it done in Runs; edit the frontend role (prompt, note, budget), save a draft, test it on the sample
  task, publish v2 and confirm the API serves it; move the Jev auto threshold to 0.90 and the daily cap to 75,
  save, confirm the stored config, and re-verify the GitHub binding.
- Jev live contract green with a real key (`FACTORY_LIVE_TESTS=1 pnpm test:live`, key in `.env`). The live API
  does not list pinned versions; `JevClient.hasModel` handles it (decision 0008).
- Decisions: 0008 (console API additions, role test runs, static serving, Jev model check).

## M6 — Hardening and scenario sign-off

Plan: containers for workers, budgets and daily cap, harness health, cleanup, calibration and retro jobs,
notifications; the ten section 2 scenarios as fake e2e tests, and live checks where credentials exist.

Status: done in fake mode; live sign-off partial (see below).

- `pnpm lint`, `pnpm typecheck`, `pnpm test` (267 tests), `pnpm e2e:fake` (25 tests) and `pnpm e2e:console`
  (4 tests) green.
- `e2e/fake/m6-scenarios.test.ts`, one test per section 2 scenario: (1) binding verified, a failing check names its
  fix, fixing it re-verifies; (2) a signed webhook creates the work item in under 10 s, a forged one is refused, the
  poll picks up the rest; (3) triage judgment stored, routed auto and shown in the picked-up comment; (4) architect →
  frontend ∥ backend → tester → reviewer with overlapping runs; (5) a role edited (prompt, skill, tool, MCP server,
  harness, budget), published and used by the next task; (6) every task cycle has a report, checks and a decision;
  (7) accept, rework, replan and escalate in one item; (8) triage, acceptance and failure class through Jev, then
  the supervisor fallback when Jev is down; (9) no LLM SDK in any manifest, no LLM API host in source, Jev the only
  HTTP host during a run and every agent process `claude` or `codex`; (10) plan comment, sub-issues, milestone,
  scheduled-job issue and an internal calibration issue in the tracker.
- Internal jobs (`factory:*` built-in schedules → `maintenance` queue): harness health with attention items and
  internal issues, workspace cleanup, Jev calibration (outcomes nightly, report issue on Mondays), role retro
  (draft version + internal issue). Notifications by webhook and/or SMTP. Container workspaces (`docker run`
  wrapping, `docker/factory-runner`, egress proxy profile in Compose).
- Budgets and the daily cap were already enforced (R1, scheduler); retro and test-run costs now count too.
- Live: `FACTORY_LIVE_TESTS=1 pnpm test:live` passes for Claude Code (2.1.309) and Jev (real key). Codex, GitHub and
  Linear live tests and the by-hand sandbox runs are not done: no `codex` binary, GitHub token or Linear key on the
  build host. Docker is not installed, so containers are tested with a stand-in runtime only.
- Decisions: 0009 (internal jobs, calibration outcome rules, retro, notifications, triage comment, containers).

## Local-first sandbox (after M6)

- Claude Code and Codex use the operator's own login and `~/.claude/settings.json` / `~/.codex/config.toml`; no
  model API key is needed. Codex config is the operator's file plus the factory's safety overlay; Codex sessions are
  shared across runs so rework can resume. The CLIs get an env allowlist (provider settings, proxies, Codex
  `env_key` names), never factory secrets.
- `sandbox.mode`: `local` git worktrees (default) or `docker` (runner image from `pnpm runner:build`, copies of the
  operator config and login, refreshed logins written back). Settings has a Sandbox section; verification checks it.
- `pnpm lint`, `pnpm typecheck`, `pnpm test` (278), `pnpm e2e:fake` (26, incl. a Docker-sandbox run through a
  stand-in runtime), `pnpm e2e:console` (4) and the live Claude Code and Jev contracts green. Docker itself is not
  installed on the build host.
- Decision: 0010.

## First live GitHub run (189-sketch/wildcode)

The orchestrator ran against a real private repository with the operator's own `gh` token, the real Jev API and
Claude Code 2.1.309/2.1.310 in local worktrees (no Codex on the host, so the reviewer fell back to Claude Code).
Issue #7 (a static landing page with node:test tests) went through binding verification, triage (Jev, auto),
supervisor plan, three sub-issues, frontend → tester → reviewer, comment commands from the operator's account,
two replans and an overnight harness pin mismatch (attention item and internal issue #11).

Factory fixes from the run:

- The factory's own comments were read back as human ones when the token is a person (decision 0011).
- Task escalation comments now name the failed checks with the last lines of their output.
- A replan ran an accepted task again; accepted tasks listed with the same key and role now carry over (0012).
- R7 escalated runs where nothing failed and only an acceptance answer was short; those now go to the supervisor
  as R8 (0013).
- Updating the PR used `gh pr edit`, which needs `read:org`; the PR stayed a draft until it moved to REST and the
  ready-for-review mutation (0011).
- The integration check summary said `max 9007199254740991`; it now says `no limit`.

Result: GH #7 is `awaiting_approval` with ready PR #17 (site/index.html, site/styles.css, tests/site.test.mjs; 22
node:test cases pass). About $6 of Claude and Jev usage across all cycles. `pnpm lint`, `pnpm typecheck`,
`pnpm test` and `pnpm e2e:fake` green.

Operator lessons, not factory bugs: on Node 22 `node --test tests/` does not run a directory (use a glob); a
project-wide test check must tolerate a missing `tests/` until the tester task adds it; the default tester role
only allows `npm test` and Playwright, so repositories without npm need a role version that allows their runner.

## Second live GitHub run (189-sketch/wildcode GH #18)

GH #18 (a 404 page) was planned and its frontend task escalated after one run, though all four checks passed. Fixes:

- The project clone's checkout stayed at the first clone (fetch never moved it), so triage, planning and skills read
  stale files: the plan said main had no `site/` after PR #17 had merged. `ensureRepo` now moves the checkout to
  the remote default branch.
- The worker was not told the project's check commands and could not run them (the frontend role allows only
  `pnpm test`). It reported `partial`, decision 0013 did not apply, and R7 escalated on an unclear failure class.
  The worker prompt now lists the checks, and Claude worker runs may run those exact commands (0014).

Result after `/factory retry`: T1 ran `node --test` itself, reported `done` and was accepted by the supervisor
(0013); T2 (tester) and T3 (reviewer) were accepted on their first run. GH #18 is `awaiting_approval` with ready
PR #22 (site/404.html, site/styles.css, tests/404.test.mjs; 43 node:test cases pass). About $2.24 of Claude usage.
No outbox failures or warnings.

## One-command start, setup wizard and npm package

Plan (decision 0016): a `factory` CLI that sets itself up and starts everything with one command, a setup wizard
and a Logs screen in the console, log format and file options, and an npm package built from one bundle.

Status: done.

- `apps/cli`: `factory` / `start` creates `~/.factory/factory.env` (generated secrets, mode 0600), runs the doctor,
  starts PostgreSQL 16 from `@embedded-postgres/<platform>` with `pg_ctl` (reused after a crash, stopped on
  Ctrl+C) unless `FACTORY_DATABASE_URL` is set, starts the orchestrator, imports `~/.factory/factory.yaml` or
  `--config` (create, update on change, bind with `FACTORY_GITHUB_TOKEN` / `FACTORY_LINEAR_TOKEN`), prints a
  `/#token=` sign-in link and opens the browser. Also `init` (interactive or `--yes`, defaults to the
  `gh auth token`), `doctor`, `logs [-f]`, `token`.
- Orchestrator: `projects.ts` (create, settings, bind, import) shared by routes, CLI and wizard; `doctor.ts`;
  `GET /api/system`, `GET /api/logs`, `GET /api/logs/stream`; logger with pretty or JSON stdout, a JSON-lines file
  (0600) and a 2,000-record buffer, with tokens redacted. Fastify's deprecated `disableRequestLogging` moved to
  `LogController`.
- Console: Setup (`/setup`; first screen when there is no project; "New project…" in the project menu) and Logs
  (`/logs`, level and text filters, live follow, download). The sign-in link signs in and leaves the address bar.
- Package: `pnpm pack:npm` bundles `apps/cli` and the workspace packages with esbuild (third-party packages
  external at the installed versions) plus `assets/{config,drizzle,console}`: 252 kB packed. Licensed
  Apache-2.0 and published as `autofactory@0.1.0` (public, account `charlie2022`, 2026-10-26). npm staged it behind
  a `0.0.0-stage` placeholder for about two minutes. `npm install -g autofactory` from the registry was then
  checked in a clean prefix: it started on the embedded Postgres, served the console and stopped cleanly.
- `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test` (320), `pnpm e2e:fake` (27), `pnpm e2e:console` (7) and
  `pnpm e2e:package` (installs the tarball with npm, starts it on the embedded Postgres, signs in, reads the
  console, system checks and logs, stops with SIGINT) green.
- Decision: 0016.

## One-shot install script

`scripts/install.sh` (bash, ShellCheck 0.11 clean, works with macOS's bash 3.2):
1. checks Node 22+, npm, git, gh and claude or codex, and offers to install Claude Code;
2. installs `autofactory` from npm, falling back to `~/.autofactory/npm` when the global prefix needs root;
3. configures with `factory init --yes`, from flags, `AUTOFACTORY_*` variables or questions read from `/dev/tty`,
   so `curl … | bash` can still ask;
4. writes the GitHub token (default `gh auth token`) into `factory.env`, never on a command line;
5. runs `factory doctor`, then starts in the foreground, with `--background` (pid file, logs in `<home>/logs`), or
   not at all (`--no-start`).

Tested against the published 0.1.0 in a scratch prefix and home:
- unattended through a pipe, with a background start (project created, GitHub bound, stopped via the pid file);
- interactive through a pseudo-terminal (the token is not echoed);
- no repository (browser setup);
- `--help`, an unknown option and a malformed repository.

## Configurable reconcile poll

A user on the npm package (no `FACTORY_PUBLIC_URL`) labelled an issue and saw nothing for minutes: the 5-minute
reconcile poll was the only pickup path and could not be changed.
- `FACTORY_POLL_SECONDS` (default 300, minimum 30, rejected at start-up otherwise) sets the reconcile interval.
- The Webhook check detail and the `factory start` banner name the interval ("picked up within 5 min").
- Documented in the CLI README, `.env.example` and new `factory.env` headers.
- Decision: 0017.

## GitHub client uses the configured trigger label

Found while reproducing GH #31 with `npm install -g autofactory` and `triggers.label: factory-repro`: the GitHub
client was built without `triggerLabel`, so the Labels check only created `factory` and the reconcile poll only
listed `factory` issues; a project with any other label was never picked up. The client now gets the project's
label, and the client cache is keyed by the project's `updated_at`, so a label or status-mapping change applies
without a restart (Linear too). Regression test in `apps/orchestrator/test/setup.test.ts` (stub `gh` on PATH).
The reinstalled tarball then picked up the test issue (GH #36) within one 30 s poll; Jev answered feature at
0.65, the supervisor triage succeeded ($0.21, 4 turns) and planning started.

## autofactory 0.1.1

`FACTORY_POLL_SECONDS` and the trigger-label fix. `pnpm pack:npm` (256.6 kB), `pnpm e2e:package`, `pnpm e2e:fake`
(27), `pnpm test` (323), lint and typecheck green.

## Live check of autofactory 0.1.1 from npm (189-sketch/wildcode)

`npm i -g autofactory` (0.1.1), `factory init --yes --repo 189-sketch/wildcode`, `FACTORY_POLL_SECONDS=30`, started
with a clean environment on the embedded Postgres. GH #41 (footer "back to top" link, readiness 5) went through
triage, plan, frontend → tester → reviewer (each accepted on its first run) to ready PR #45 in about 5 minutes and
$2.25; `/factory approve` moved it to done and closed the sub-issues. GH #37 (readiness 2) went to needs_info and
the analyst posted four questions. No warnings or errors in the log; all 40 outbox rows sent on the first attempt.

Fixes from the run:
- The picked-up comment said "A plan follows here" when triage sent the item to needs_info, awaiting_human or
  rejected; it now says what follows.
- The Monday 04:00 calibration job opened an internal issue (GH #40) that said only "No judgments settled this
  week"; an empty report is no longer filed.
- An item left in needs_info without questions (GH #37 on another host showed "Questions follow" and nothing
  after it). The clarify job is not retried by the queue, `recover()` did not cover needs_info, and a run
  cancelled by Ctrl+C was read as "no questions" and queued the generic one. Now the job runs once per needs_info
  entry (it skips when its comment is already queued), posts the generic question only when the run itself
  fails, posts nothing when the run is cancelled, and `recover()` sends it again on start. Reproduced live by
  stopping the factory 6 s into the clarify run of GH #47 (generic question after restart) and checked with the
  rebuilt tarball on GH #48 (the five real questions 20 s after restart). Tests in `recover.test.ts`.

- An owner who answered the questions with "you decide" (GH #37) was triaged at readiness 2 again and asked five
  more questions; needs_info had no exit but another reply. The factory now asks once: after a reply, low
  readiness goes to planning, and the supervisor decides the open points with best practice and lists them as
  assumptions (0018).
- GH #48's frontend task escalated with "The run crashed (exit 1: success) again after a retry": the operator's
  Claude account had reached its 5-hour usage limit. The adapter now reports a usage limit with its reset time,
  runs on that harness wait until then, and the new Act rule R2L retries the task without using R2 (0019).
- After `/factory retry`, GH #48's frontend, tester and reviewer tasks were accepted, and the deployer task failed
  with `spawn docker ENOENT`: the plan used the container-only deployer on a host without Docker. Plans now only
  use roles that can run here, and the adapter names a missing runtime (0020).
- On GH #60 a person answered an escalation with `/factory approve`, as the comment suggested. The item went
  straight to `accepting`: the escalated frontend task's CSS was never merged, the tester and reviewer tasks never
  ran, and the PR (merged as "every task passed") held only an earlier test-helper fix. On an escalated item,
  approve now accepts the escalated task as a human decision (`human_approve`), merges it as usual and lets the plan
  finish; it is refused, with the reason, when that task's run or a required check failed or when tasks are
  unfinished. The approval comment counts how tasks were accepted, and the escalation comment says what each
  reply does (0021).
- Toward finishing issues without a person (only clarifying questions wait for one): an Act escalation now goes to
  the supervisor in `Mode: recover` first (R14). It accepts work that passed its checks, reworks with instructions
  (answering the agent's questions itself), retries or replans; it escalates only with a question for the issue's
  author. The budget (R1) and a supervisor question for the author (R8) still wait for a person, and
  `policies.auto_recoveries` (default 3) bounds recoveries per item. R8 rework instructions now reach the agent
  (0022).
- 21 of 78 live agent runs on wildcode had tool calls refused, mostly `node -e`, `/tmp` writes and read-only git;
  on GH #60 that blocked T5. Writing agents may now run the programs the project's checks run, everyday file
  tools and read-only git, with a per-run scratch dir as `TMPDIR`. Claude Code's `permission_denials` are recorded
  on `run.finished`, logged, shown to Act and recovery, and named in the next cycle's prompt (0023).
- Nothing ever merged a PR (`merge_on_approve` was declared but unused), and nothing restarted a stopped factory.
  With `policies.auto_merge: true` the factory now squash-merges its PR after every task is accepted and the full
  checks pass, unless the plan asks for a person, and the item goes to done. `factory service install` runs the
  factory as a systemd user service that restarts itself (0024).
- Codex roles ignored their tool rules: `frontend` runs on Codex with `Edit(server/**)` and `Bash(curl:*)` denied,
  and nothing told the agent or checked them. A Codex prompt now names the role's denied paths and commands, and a
  required `role_rules` check after each Codex run fails the task when it changed a denied path or ran a denied
  command (read from the run's transcript). Network denies were already covered by the sandbox (0025).
- Codex saw only the start of each skill: the first 20,000 characters of `SKILL.md` text across all skills, no
  other skill files, and nothing at all for skills past the cap. Codex runs now get every skill's whole folder in
  `<worktree>/.codex/skills/factory-<name>/` (hidden from git), and the prompt says where the rest of a cut skill,
  a skill past the cap and each skill's other files are (0026).
- A resumed Codex run (rework) got only the briefing: its role prompt, role rules and skills were only in the
  session's first prompt, which Codex can compact away. A resume now repeats the role prompt and rules and lists the
  skills with their descriptions and folders, without inlining the skill text again (0027).
- A problem one task found in another task's work had no way back: a reviewer's `request_changes` reworked the
  read-only reviewer, and a tester whose test failed on a backend bug was told to fix it. Reports now carry
  `findings` (problems outside the task's own paths). Code routes each blocker or major finding to the accepted task
  that owns the file, and rule F1 reopens it: the owner resumes its own session with the findings and the reporter's
  failed checks, its branch takes in the integration head, and the reporter checks again once the fix is accepted.
  `policies.max_reopens` (default 3) bounds it; minor findings are listed in the PR (0028).
- The work item's Check phase only ran the full checks: nobody checked the merged change against the issue, a
  failed merged check escalated even when one task's merge broke it, and a reviewer's unplaceable finding reworked
  the reviewer. Now a `checker` role runs the merged work end to end in a throwaway worktree, Jev judges every
  task's criteria plus `ISSUE` on its report, and rules C1–C4 decide: PR ready (uncertain answers listed, no
  auto-merge), reopen the owners (C2, findings routed by file), replan (C3), or escalate (C4). A failed merged check
  is rerun, run at the base (a broken default branch escalates) and bisected over the task merges to the task that
  broke it. A read-only task's unplaceable finding replans (F2). `policies.checker` (default true) turns it on;
  F1, F2, C2 and C3 share `policies.max_reopens`. Migration `0003` adds the `checker` run kind and lets a finding
  have no reporting task (0029).

## autofactory 0.2.0

Decisions 0017–0029: clarifying questions once, usage limits as a wait, plans limited to roles this host can
run, escalation recovery, writing agents running the project's runtime, self-merging PRs and a restarting
service, Codex role rules and skill folders, findings reopening their owner task, and the work item checker
(Check phase, rules C1–C4, bisect of failed checks; migration 0003). `pnpm pack:npm` (282.2 kB),
`pnpm e2e:package`, `pnpm e2e:fake` (46), `pnpm test` (423), lint and typecheck green.

## Live check of autofactory 0.2.0 (189-sketch/wildcode GH #70, #75)

- GH #70's architect task escalated with "Budget: spent $16.04 of the $15.00 budget" while the architect's
  `max_cost_usd` was $1.50, a published role budget raise did not reach the task, and `/factory retry` silently
  escalated again. Claude Code 2.1.311 reports a resumed session's cumulative `total_cost_usd`, which the factory
  stored as each resumed run's cost (rework cycles, repair turns, checker rounds). The adapter now records the
  invocation's own share (and subtracts the session's earlier total when `--max-budget-usd` empties `usage`); runs
  are capped at what the item and the day have left; a task's runs take their limits from the role's current
  published version; `/factory retry` is refused while the budget is spent, and R1 says to `/factory budget` first
  (0030).

## autofactory 0.2.1

Decision 0030: a resumed Claude run is billed only its own cost, every run is capped at what the work item and the
day have left, a task's runs take the role's current published limits, and `/factory retry` is refused while the
budget is spent. Live on wildcode GH #75: eleven runs, each well under its cap, $3.35 by the second frontend task.

## Live check of autofactory 0.2.1 (189-sketch/wildcode GH #86)

- A reviewer that approved, with every criterion PASS and file-by-file evidence, was judged against its own empty
  diff: Jev answered `report_consistent` 0.10, and F2 replanned a correct review (GH #75 replanned five times this way).
  Read-only tasks are now judged against the change they reviewed, the worktree over the default branch (0031).
- On Windows an item stayed in `planning` for hours with nothing in the log: agent CLIs got none of the Windows
  environment (`SystemRoot`, `USERPROFILE`, `APPDATA`, and `Path`, dropped by a case-sensitive match), and a hung
  run was never stopped, because the process-group kill throws on Windows and was swallowed. Agents now get the
  Windows basics, matched without case; Windows runs are stopped with `taskkill /T /F`; and every run's start,
  agent events and finish are in the log at info (0032).
- Nothing moved an item whose job was lost, for example a planning job that threw: recovery ran only at boot, and
  even a restart left the item waiting, because the dead process's job stayed `active` in pg-boss for up to 4
  hours and held the singleton key the re-sent job needed. Every poll now resumes this factory's stalled items
  (no job queued or running, no live run, quiet for 2 minutes) from the step they stopped at, and escalates one
  that does not move after 3 resumes. Boot fails the jobs the old process left active.
- The Linux and Windows factories both worked GH #86. The picked-up comment now carries a claim, the earliest
  claim on an issue wins, and a factory leaves issues that another factory claimed or worked before claims.
  Items picked up before claims claim their issue on the next poll, or stand down quietly when the other factory
  was first. Git commands in the shared clone run one at a time, so parallel items no longer collide on git's
  lock files (0033).
- A tool that fails inside a run was already the agent's to handle, but its output could still end the factory:
  a NUL character (a binary file printed by a tool) made the fire-and-forget run log insert fail, and that
  unhandled rejection exited the process with every run in it. NULs are dropped, event sinks and the stream
  handler cannot fail a run, a harness job that throws fails its run so R2 retries it, failed tool calls are
  logged, and `factory start` logs stray errors and keeps running (0034).

## autofactory 0.2.3

Decisions 0031 to 0034: a review is judged against the change it reviewed, agent runs work on Windows and log every
event, each poll resumes stalled work, an issue belongs to the factory that claimed it first, git commands in the
shared clone run one at a time, and a failing tool or bad agent output stays inside its run.

## Live check of autofactory 0.2.3 (wildcode, Windows)

- On a Windows host with `gh` logged in, a supervisor run spent four of its ten minutes on WebFetch calls to the
  GitHub API and re-fetched results it found "swapped". The supervisor could not run `gh`: its role denied `Bash`,
  and control roles ignored their allow list, including rules added on the Agent roles screen. Every role's tool
  rules now apply (control roles never get write tools), the seed supervisor may run read-only `gh` commands and
  is told to prefer them, agents get the operator's `GH_*` login variables, a project can name more host variables
  (`harnesses.env_passthrough`), and `config/` updates seed roles nobody edited (0035).

## autofactory 0.2.4

Decision 0035: every role's tool rules apply (control roles never get write tools), the supervisor reads GitHub
with read-only `gh` commands, agents get the operator's `gh` login and the host variables a project names, and
`config/` updates seed roles nobody edited.

## Live check of autofactory 0.2.4 (wildcode GH #112, #118, Windows)

- A person closed the stalled GH #112 and opened GH #118 with the same text. The supervisor's triage named #112, by
  then cancelled, as a duplicate, and #118 was rejected. `/factory replan: #112 has closed by user` on #118 got no
  answer: the poll does not read comments on rejected items, no rule leaves `rejected`, and the colon made
  `replan:` an unknown command. A duplicate must now be open work (the supervisor gets the list, and code checks the
  answer), `/factory replan` or `/factory type` plans a rejected item, the poll reads a rejected item's new
  comments, and a colon after the command word is accepted (0036).

## autofactory 0.2.5

Decision 0036: an issue is a duplicate only of open work, `/factory replan` or `/factory type` from someone with
write access plans a rejected item, the poll reads new comments on rejected items, and `/factory replan:` (with a
colon) is read as `replan`.

## Common tools and refused-tool prompts (0037)

- Every role may use the common Claude Code tools (`Read, Grep, Glob, Edit, Write, NotebookEdit, Bash, WebFetch,
  WebSearch, Task, Skill`) unless its owner takes one out of allow and puts it in deny. The seed roles list them
  and keep only the denies that define the role (`git push` everywhere, `Edit(src/**)` for analyst, architect and
  tester, and the like). Control runs still never write.
- A tool call Claude Code refuses is stored with the rule that would allow it. The console shows the selected
  project's refusals on every screen, with an editable rule and Allow / Dismiss. Allow publishes a new role
  version (keeping an open draft newest), and a task's tool rules are now the role's current ones, so the next
  run has the rule.

## autofactory 0.2.6

Decision 0037: every role may use the common Claude Code tools unless its owner removes one, and a tool call an
agent was refused shows in the console with Allow / Dismiss; Allow publishes the rule for the role's next run.

## Live check of autofactory 0.2.6 (wildcode, Windows)

- Runs kept being refused Glob and WebFetch after the operator allowed them. The roles already allowed both, so
  the console's Allow changed nothing. The calls were not refused on Linux with the same flags and settings (plan
  and acceptEdits, background sub-agents, `~` paths). The console now says when a role already allows a refused
  rule and lists matching deny and ask rules in Claude Code's own settings files (operator, managed, repository)
  (0038). The Windows cause is still open.

## Live check of autofactory 0.2.6 (wildcode GH #132, Linux)

- A small site change spent $8.74 in 31 minutes and stopped at the usage limit. All three reviews approved, but
  every review criterion was judged "no claim" (a review has no per-criterion claims) and F2 replanned on those
  low scores, adding review and report tasks until the reopens ran out: $3.97 of the total. Two triage jobs also
  failed on the kind `enhancement`. Reviews are now judged on their verdict, findings and summary; F2 replans only
  on findings, failed checks or a request for changes; a free-text triage kind maps to a work kind (0039).

## autofactory 0.2.7

Decisions 0038 and 0039: a refused call the role already allows is shown as coming from outside the factory, with
Claude Code's matching settings rules; a review is judged on its verdict, findings and summary; F2 replans only on
what a read-only task found; a free-text triage kind maps to a work kind.

## Briefings for smaller models (0040)

- Worker briefings list the files the task's dependencies changed ("Start here"), four numbered working steps
  (review steps for read-only tasks), and the repository map with the README's start. The supervisor writes goals
  for a newcomer (files by path, what done looks like) with as few tasks as the playbook needs. The seed role prompts
  no longer assume API contracts or an accessibility lint.

## autofactory 0.2.8

Decision 0040: worker briefings list the files to start from, numbered working steps and the repository map; the
supervisor writes goals for a newcomer with as few tasks as the playbook needs; the seed role prompts assume nothing
about the project.

## `factory uninstall` (0041)

- New command: removes the service if it runs this home, refuses while a factory answers on its port, stops the
  embedded Postgres and deletes the home after asking. `--keep-data` keeps the folder and `--yes` skips the question.
  It refuses a folder that holds the user's home or has no `factory.env`, and leaves an external database alone.

## autofactory 0.2.9

Decision 0041: `factory uninstall` removes the service, stops the embedded Postgres and deletes the home after asking.

## Every seed role runs on Claude Code (0042)

- The seed `frontend` and `reviewer` roles name `claude_code`, so every seed agent runs on Claude (asked for by the
  operator, so benchmarks compare one model family). A task the plan leaves at `harness: null` runs on its role's
  harness, the reviewer included; 0007's "review on the other harness" rule is gone. The M4 scenario names Codex for
  its frontend task in the plan, so two harnesses still run in parallel there.

## Benchmark (0043)

- `pnpm bench` runs real issues through the whole factory: the orchestrator in-process on its own database
  (`factory_bench`), the fake tracker, a bare git remote and the real `claude` CLI, every role on one model (default
  `claude-haiku-4-5`: a weaker model finds problems sooner). The bench plays the person (scripted replies when the
  item waits on one) and judges the result on hidden tests the agents never see, plus the project's own checks.
  Report and per-task logs, transcripts and checkouts go to `bench-results/`; `--save-baseline` and `--strict` flag
  regressions. Role budgets are scaled up (×3) and the item budget is $20 for the bench only.
- 14 tasks: 8 on `textkit` (a small library written for the bench: feature, bug, multi-file feature, refactor,
  docs, question, a report that is not a bug, an issue too vague to build) and 6 on the operator's real site,
  `189-sketch/wildcode` at a pinned commit (fetched with `GH_TOKEN` for that git command only). `pnpm bench --check`
  checks every task without a model; the unit tests do the same for the local ones.

## A bug's reproduce task is accepted with its new test failing (0044)

- Found by the first benchmark run (`bug-paginate`, Haiku 4.5): the bug playbook's tester wrote the failing test it
  was asked for, the required test check failed, R8 sent it back and R10 replanned into the same plan, twice in eight
  minutes. A bug's reproduce task (a tester that every fix builds on) now has an optional test check, and the
  briefings tell it to write a failing test and the fix task to make that test pass.

## A plan can say nothing needs to change (0045)

- Found by the benchmark (`wildcode-404-home`, Haiku 4.5): the issue asked for a "back home" button the 404 page
  already has. The supervisor noticed ("tasks verification-only") and still planned a spec, a styling check, a tester
  and a reviewer, because a plan needed tasks; its goals also named `pnpm test:unit`, which the repository does not
  have. A plan now has `no_change` (the reason with files and lines, and no tasks): the item is rejected with that
  evidence, and `/factory replan <what you see>` overrules it. The plan briefing lists the project's real check
  commands.

## The item check replans on what the checker finds (0046)

- Found by the benchmark (`wildcode-404-home`, Haiku 4.5): the checker proved every criterion, Jev's
  `check.acceptance` answered under 0.8 on some, and C3 replanned three times into the same work before escalating
  ($2.72, 31 minutes). A criterion is now unmet only when the checker says so, or it does not claim it and Jev does not
  find it met. A proven criterion with a low answer, and a doubted `report_consistent`, pass C1 and are listed in the
  pull request for the reviewer (no auto-merge).

## The benchmark runs on GitHub (0047)

- `pnpm bench --github 189-sketch/wildcode` runs the wildcode tasks through the real GitHub binding: real issues,
  scripted replies posted as the token's login, sub-issues, pull requests and HTTPS pushes. The bench uses its own
  trigger label (`factory-bench`) so the repository's real `factory` issues are left alone, refuses to start on
  issues assigned to its login or on a moved default branch, never merges, and closes the issue, sub-issues and pull
  request and deletes the factory's branches after judging (`--keep` leaves them). First run:
  `wildcode-how-to-test` passed on GitHub #153 ($0.32, 5 minutes), and `wildcode-404-home` passed on #157: the plan
  said `no_change` and the item was rejected in a minute for $0.10 (before 0045/0046: escalated after 31 minutes, $2.72).

## Project preferences (0048)

- A reply to the factory's questions or to an escalation, and a `/factory replan` note, from a person with write
  access may decide something for later work too. A small supervisor `learn` run distills it (usually into nothing),
  the factory records it as P-n, says so on the issue, and every later plan, decision, clarify, worker and checker
  briefing of the project carries it, fenced. `/factory forget P-n` retires one; `policies.learn_preferences` turns it
  off. The bench can seed preferences and score learning (`wildcode-footer-contact`), and now waits for the factory's
  questions before it replies, as a person would.

## Replan when the plan's paths are too narrow (0049)

- Found on GitHub (`wildcode-add-project`, #167): the card needed the repository's allowlist test changed too; the
  agent did it, `forbidden_paths` failed, and three reworks asked it to undo a needed change until R6 escalated
  ($0.57). Rule P1 replans instead, naming the files, when that is the only failed required check and policy allows
  every file; it uses the item's reopen budget.
  On GitHub (#186) the supervisor still split the allowlist into a later task and P1 fired again; now a replan that
  keeps the task's key gets the needed files added to that task's paths by code.

## The factory sees its pull request; earned autonomy (0050)

- A person merging or closing the factory's PR on GitHub now moves the item (done, or rejected with how to replan);
  before, the item waited in `awaiting_approval` forever. Checked read-only against real wildcode PRs (#145 merged,
  #177 closed).
- `policies.autonomy: { kinds, max_size, earn_after }`: a listed kind of small, unflagged work whose last N PRs people
  approved unchanged merges without a person, with the reason on the issue. Off until a project lists a kind.

## Events start work (0051)

- `policies.watch_default_branch`: a built-in schedule runs the required checks on each new head of the default
  branch and, when one fails, opens a bug issue for the factory with the failing output (one at a time). Works
  without CI (wildcode has none).
- A pull request review that requests changes becomes a replan with the review and its line comments as the note,
  once per review, from people with write access.

## Pull request events (0052)

- `pull_request` and `pull_request_review` webhooks sync the item behind the PR at once (the same idempotent code as
  the poll); comments in the PR conversation, including `/factory` commands, count as the item's comments, by webhook
  or poll. The hook now subscribes to reviews, and verify updates older hooks.

## Feishu channel (0054)

- `channels.feishu` and `FACTORY_FEISHU_CLI` (a bot-only `lark-cli` wrapper, as in dsh-superagent-prototype). What
  asks or tells a person goes to the project's Feishu group, one thread per work item. That covers questions,
  type, escalations, approvals, how the item ended, command replies and preferences.
- A reply in the thread from a person on `allowed` is the item's comment: answers, `/factory` commands, approvals.
  It is mirrored onto the issue.
- A message to the bot (a mention in the group, or a direct message) opens an issue that the factory picks up, in
  that message's thread.
- Every message in or out, ignored ones included, is a `channel_messages` row
  (`GET /api/projects/:id/channel-messages`), so all channels are seen in one place. Briefings read Feishu replies
  next to issue comments, fenced.
- Tested against a stub bot and a stand-in `lark-cli` for the process handling. Not yet run against a real Feishu app.

## The checker waits out a usage limit (0055)

- Found on GitHub (`wildcode-add-project`, #218): with the 0049 fix the work was right (hidden tests and all 163
  project checks passed), but the account hit its usage limit during the checker. C0's retry hit it again and C4
  escalated ($0.99). Rule C0L retries without spending C0, and the checker job waits for the reset.


## Directory paths (0056)

- Found on GitHub (`wildcode-footer-contact`, #255): a tester allowed `tests/` failed `forbidden_paths` for the test
  it was asked to write, because picomatch reads `tests/` as that exact path. P1 replanned it ($1.35 against $0.82).
  `dir/` and a bare `dir` now cover what is under them in the path check, role denies, P1 widening and finding
  routing. A forbidden `secrets/` used to forbid nothing.
- With 0049 and 0055, `wildcode-add-project` passed on GitHub (gh-6, $1.48, one P1 replan that kept the needed test
  file with its task). gh-7 reran the other wildcode tasks with the latest code.

## Models in the console

- Agents: each role has a Model field (empty: the harness default), shown in the role list; switching harness clears
  it, since a model id belongs to one CLI. Settings: each harness has a default model for roles that name none.
  Both already existed in the role spec and `harnesses.<kind>.model`; the console could not edit them.

## autofactory 0.3.0

Decisions 0042-0056: every seed role on Claude Code, a reproduce task accepted with its failing test, `no_change`
plans, the item check replanning on what the checker finds, project preferences, P1 replans for narrow paths, the
factory following its pull request (merge, close, reviews, webhooks, PR comments) and earned autonomy, a red default
branch opening a bug, the Feishu channel, the checker waiting out a usage limit, directory paths, and editing each
agent's and harness's model in the console.

## Feishu and the newer policies in the console

- Settings has a Feishu section for `channels.feishu`: on/off, group chat id, bot open id, the people who may act
  (open id and name, added and removed in place), intake and what is forwarded, with the id formats checked as you
  type. `GET /api/system` reports `channels.feishu` (whether FACTORY_FEISHU_CLI gave this factory a bot), and the
  section says how to add one when it is missing.
- Policies and budgets adds `learn_preferences` (0048), `watch_default_branch` (0051) and earned autonomy (0050:
  kinds, largest size, approved pull requests needed), warning when the checker is off.
- Fixed: Settings dropped unsaved edits whenever the project was refetched for anything else (a binding turning
  verified, live events); the form now resets only when the saved settings change.

## Run limits in the log

- Asked after a supervisor triage stopped on `error_max_budget_usd` at $1.71 although the operator expected a $100
  cap: the published seed role caps at $1, and nothing showed which limit a run got. Every `run started` (role runs:
  triage, plan, clarify; task runs) and `checker started` line now carries the role version, model, max turns and
  minutes, the `max_budget_usd` passed to the CLI, `limited_by` (`role`, `work_item` or `daily`) and the numbers it
  came from (role cap, item budget and spent, daily cap and spent today). `runCostCap` returns that breakdown.

## autofactory 0.3.1

Settings edits the Feishu channel, preferences, branch watching and earned autonomy, and keeps unsaved edits across a
refetch; every run's start log shows its role version, model and budget cap, and which limit set it.

## Agent prompts without factory internals

- Found from a Windows run refused by Claude Code's auto mode classifier: the clarify briefing named
  `docs/decisions/0048`, and the agent searched the installed factory for it. Read against the 765 prompts and 386
  role prompts of the benchmark runs: the checker's role description named 0029 (29 prompts), and the supervisor's
  "Decisions so far", escalation and recovery text carried rule ids (R8, P1, C3, R14), which read like the task keys
  R1 and F1. Decisions now say who decided, escalations and recoveries give the reason, and a test keeps decision
  references out of agent-facing strings and role descriptions.

## Project folders (0057)

- One instance serves every project, and each has `<home>/projects/<slug>/`: `factory.yaml`, `project.env` (its
  tokens, else factory.env's), `workspace/` and `runs/<run-id>/` (also check, bisect, integration and main-health
  logs, role test runs and retros). `factory start` imports every project folder; `factory init --repo` adds one.
  Projects cloned before keep `workspaces/<slug>`, and a home `factory.yaml` is still imported.

## autofactory 0.3.2

Decision 0057: one instance serves every project, each in `<home>/projects/<slug>/` with its own `factory.yaml`,
`project.env`, checkouts and runs, and `factory init --repo` adds one. Agent prompts no longer carry decision numbers
or rule ids.

## autofactory 0.4.0

Decisions 0058–0060: issues and answers from the console, the two-layer interaction (the liaison answers on every
channel), the watchdog, a lane per project, a quiet tracker, the pull request watcher, reminders, follow-up proposals,
Ask the factory, linked identities and backups.

## Issues and answers from the console (0058)

- The conversation is apart from its channels: `conversation.ts` raises `issue.requested`, `message.received` and
  `message.posted` the same way for every channel, and the tracker, Feishu and the console are adapters in `channels/`
  (one implementation of what a reply means, instead of one per channel). `channel_messages` now records the
  tracker's side too, so a work item's whole conversation is one query.
- Monitor: **New issue** opens the issue on the project's GitHub or Linear as the factory, and the factory picks it up
  as soon as the tracker has it (no webhook or poll wait; Feishu requests get this too). A needs-info card offers
  **Answer**.
- Run detail: a **Conversation** card shows the factory's questions and reports with where each was delivered, people's
  replies from the issue, Feishu and the console, and a reply box (answers, or `/factory` commands as the operator).
  Replies are mirrored onto the issue.
- Fixed: messages forwarded to Feishu carried `{{link:...}}` placeholders (a PR URL in an approval); `onSent` now gets
  the resolved op.
- Fixed: a live stream opened for a newly selected project started at the newest event, so a binding verified while
  the console switched to it stayed "Verifying…" until the 30 s refetch. The server now fixes the stream's starting
  point before it answers, and the console refetches once whenever the stream opens.

## Two layers, events, people first, a watchdog (0059)

- The interaction layer: a free-text message from someone who may command the factory, on any channel and in any
  state but needs_info, goes to the new `liaison` role on its own `interact` lane. It starts fresh from the ledger
  (state, plan, tasks, decisions, the whole conversation, preferences), answers where the person wrote, and may ask
  for replan, pause, resume, stop, approve, retry or type, which code applies through the same commands under the
  person's own permission. Plan A agreed in one channel and Plan B in a plain GitHub comment now replans the running
  work (e2e: `follows Plan A from one channel, then Plan B…`). A message between people gets no answer; a stranger's
  is recorded and left alone. New contract: `interaction`.
- A top-level Feishu message that names an item (`#12`, `GH #12`, `STO-91`) is a message to it, not a new issue.
- The watchdog: a database probe every 15 s; `factory start` restarts its embedded Postgres when it stops answering,
  and after 2 minutes down the process exits for the service manager. Tracker writes that fail on an outage are
  retried for about a day instead of dying after four minutes; dead writes come back when the binding verifies again
  or from Retry on the Monitor.

## Phase 2: lanes, a quiet tracker, watchers (0060)

- A lane per project: the checker, clarify, integration and Act queues run jobs of several projects at once, each
  project within its share, so one project's long check no longer holds up another's.
- A quiet tracker: phase comments are off by default; the plan comment (`sync.plan_comment`) is edited in place with
  where each task stands. Chat gets a plan once per version, not per checkbox.
- The pull request watcher: failing CI on the factory's PR is a replan by the factory (once per head commit, twice
  per item at most); a branch behind or conflicting with the default branch is merged, checked and pushed by the new
  `pr-refresh` job, or the conflicting files are reported and nothing is pushed. `policies.watch_pull_requests`.
- Reminders: items waiting on a person are reminded after a day of silence, twice; an unanswered `needs_info` item
  then goes ahead with stated assumptions through the new engine event `wait.expired`. `policies.reminders`.
- Follow-ups: with `policies.propose_follow_ups`, reported follow-ups and open minor findings become one
  `factory:proposed` issue per item, started only when someone adds the trigger label.
- Conversation without a work item: a top-level Feishu message, or **Ask the factory** on the Monitor, goes to the
  liaison in project mode. It answers about the project (open work and what it waits on, today's spend) in the
  message's thread or the console panel, and opens the issue when the message asks for work (`action: request`).
- One person, every channel: `people` links a GitHub login, a Linear name and a Feishu open_id to one name, used in
  the conversation, the briefings and the liaison. Settings → People. Grants nothing.
- Backups: `factory backup` and `factory restore <file>`, a logical snapshot of every table (the embedded Postgres has
  no pg_dump), and a nightly backup at 03:30 while `factory start` runs the embedded database. The newest 7 stay in
  `<home>/backups`. Checked live: backup from a running scratch factory, restore with it stopped.

## autofactory 0.4.1

Decision 0061: the factory pulls the item's branch before working on it and never pushes over people's commits.

## Pull the item's branch first (0061)

- The factory pulls `factory/<key>` before it starts or merges a task, refreshes a pull request or pushes, so commits
  people push to the branch are kept and reach the agents. The push's lease names the remote commit it pulled.
- A conflicting push in the last moments before the factory's push escalates the item: the factory's work goes to
  `factory/<key>-unmerged` for a person to merge, then `/factory approve` publishes it.

## Unrestricted roles and the run page in tabs (0062)

- Agent roles: **Allow everything** turns every permission check off for a worker role in one click, for testing.
  Claude Code runs with `--permission-mode bypassPermissions` (what `--dangerously-skip-permissions` sets) and no tool
  rules; Codex with the new `sandbox: danger-full-access`, without its role rules in the prompt or checked after the
  run. **Turn off** restores what the role had. Control roles stay read-only, as do Codex reviewers.
- Run detail is in four tabs (Overview, Agent, Checks, Conversation), each fitting one screen: the agent log fills
  the window, the conversation scrolls in its own box. Agent and Checks have a task picker, the badges show the
  live run, the check result and a waiting item, and the tab is kept in the address (`#agent`).

## autofactory 0.5.0

Decision 0062: unrestricted roles in one click (Allow everything on Agent roles), and the run page in tabs.

## Cost is the only limit (0063), and agent quotas per task (0064)

- No count ends the work any more: no PDCA cycle limit, no `--max-turns`, no "retry once" (R2, R3, R12, the
  checker's C0), no repeated-failure escalation (R6), and no limits on supervisor recoveries, reopens, plan repairs or
  CI replans. Removed settings: the role's `max_cycles` and `max_turns`; `policies.max_cycles_per_task`,
  `escalate_on_repeated_failure`, `auto_recoveries` and `max_reopens` (older files still load). `tasks.max_cycles`
  is dropped (migration 0006).
- What ends a loop: the budgets (R1, checked before every task, checker and planning run), and R15/C4 when a round
  spent nothing (a CLI that crashes on start, unpriced Codex or Jev), since cost could not end that.
- Each agent's `budget.max_cost_usd` is its quota per task (per issue for the supervisor and checker), $20 for every
  seed role. A used-up quota stops the next round with R1 and waits for a person; work that passes is still accepted.
- The totals are separate (`budgets.per_work_item_usd`, `budgets.daily_usd`), and their defaults rise to $40 and
  $150. Every cost limit accepts `unlimited`
  (console: an Unlimited switch; `/factory budget unlimited` for one issue). `work_items.budget_usd` may be null
  (migration 0007).

## autofactory 0.6.0

Decisions 0063 and 0064: cost is the only limit on the loops, each agent has a quota per task ($20 by default), every
cost limit can be unlimited, and the default budgets are $40 per issue and $150 per day.

## The diff size limit in Settings (0065)

- `checks.max_diff_lines` defaults to `-1`, no limit; a number (at least 1) still fails `diff_size` above it. The
  console edits it in Settings → Policies and budgets → Change size, with an Unlimited switch that saves `-1`.

## autofactory 0.7.0

Decision 0065: the diff size limit is edited in Settings → Policies and budgets, and has no limit by default (`-1`).

## A team toward one objective (0066)

- **No change-size limit.** The `diff_size` check and `checks.max_diff_lines` are gone; older settings load and drop
  the key, and Settings no longer shows "Change size". Migration 0008 marks stored `diff_size` results as retired
  (never required), every reader skips them, and at boot work escalated only by them is decided again on its runs
  (`escalation.obsolete`), without running anything again.
- **Small issues, small plans.** Playbooks have a `small` path: triage size XS or S, not high risk, checker on → at
  most two tasks, no required tester, reviewer or spec; the checker verifies the merged work.
- **The supervisor coordinates.** Its runs are scoped in code: `judge` (decide, recover, triage, learn, Jev fallback)
  reads files only; `plan` reads files and the web, no commands or subagents. Planning opens only the files the issue
  points to. Decide and recover briefings list each criterion with Jev's answer and the agent's evidence, with the
  rule to judge from them and route settings, tool and plan problems to a replan or a person.
- **Handoffs.** Dependent tasks get the evidence per criterion, commands, risks and the factory's passed checks of
  the work they build on, and the rule to build on it; every task sees the plan's objective and who owns what; the
  checker is told which full checks already passed on its exact commit and does not rerun them.
- **Progress.** Runs keep a fifth of their time (1–5 min) for a wrap-up turn: when the work time is up, or the checks
  passed on the latest change and 20 more tool calls changed nothing, the session is asked for its report instead of
  being discarded. Act rules NP (a rework or retry that ended exactly where the last round did → the supervisor finds
  another way), NP2 (that did not move either → a person) and ENV (a check whose command cannot run on the host → a
  person).
- **Configuration changes reach running work.** Saved settings, a published role version (`role.published`, new) and
  allowed tools since a task's last decision are listed in its next round; failures of checks no longer configured
  are dropped from rework feedback.
- **Timing.** `GET /api/work-items/:id/timing` and the run page's **Timing** tab: total, each PDCA phase, time waiting
  on people, each task's cycles (waiting, queued, Do, Check, Act) and attempts, the supervisor and checker runs, and
  the agent time added up.

## The supervisor delegates commands (0067)

- `plan` and `decision` have `investigate` (`null` or `{ role, request }`). When the supervisor needs a command run
  or a fact found, the factory has that worker agent (default the tester) do it in a throwaway worktree of the task
  branch, the default branch or the integration branch, then asks the supervisor again with the answer. Repeats and
  investigations after a free one are refused; cost ends the loop otherwise.

## autofactory 0.8.0

Decisions 0066 and 0067: small issues get small plans, agents hand on their evidence and the factory's checks, the
supervisor coordinates and has agents run its commands, wrap-up turns and the NP/ENV rules end no-progress loops,
the Timing tab shows every PDCA phase and attempt, and the change-size limit is gone.

## Retired rules in old text (0068)

- Criteria about the change-size limit are dropped from briefings, Jev judgments and Act; new plans with one are
  rejected; any briefing that still mentions the limit says it no longer applies.

## Clean up after work (0069)

- A run's scratch folder is removed when it ends; Claude Code gets `TEMP`/`TMP` (Windows) as well as `TMPDIR` there.
- An accepted task's worktree is removed right after its merge; a reopened task gets it back from the integration head.
- A settled item gets a `tidy` job: a done item has its PR made sure of (a dead write is revived, a missing one
  published), then its worktrees (incl. investigations) and local branches go and the clone follows the default
  branch. Rejected, cancelled and failed items keep theirs for 7 days. The nightly cleanup tidies done items of any age.
- Tests: workspace (tidy, recreate after removal), harness (scratch removed, temp env), maintenance (cleanup rule),
  e2e/fake/tidy.test.ts (merged item, accepted tasks, a dead PR write revived on approval).


## autofactory 0.9.0

Decisions 0068 and 0069: text written while the change-size limit existed no longer steers agents (no more hunting
for a `diff_size` guardrail), and finished work cleans up after itself: run temp files when a run ends, a task's
worktree once it is merged, and a done item's PR check, worktrees and local branches right away.

## HTTPS with Caddy (0070)

- `factory gateway <domain|IP>` (status, off, `--email`, `--internal`, `--upstream`); `factory start` runs Caddy beside
  the factory with the certificate in `~/.factory/gateway`: Let's Encrypt for a domain, its short-lived IP certificate
  for a public IP, Caddy's own CA for a private one. Banner, `factory token` and `factory doctor` show it.
- `scripts/install.sh --https <domain|IP|auto>` installs Caddy if missing or too old, allows ports 80/443, and runs
  `factory gateway`.
- Tests: apps/cli/test/gateway.test.ts (addresses, Caddyfiles, doctor check, the command, a supervised Caddy that
  crashes once). Checked by hand with Caddy 2.11.9: every generated Caddyfile adapts; a live proxy streams SSE.

## Model tiers and roles as agents (0071, 0072)

- Roles name a tier (`deep`, `standard`, `light`) and an effort; `harnesses.<h>.tiers` maps tiers to models (Claude
  Code: opus, sonnet, haiku). Supervisor plan keeps deep/high; decide runs at medium effort, triage and Jev fallbacks
  on standard/low, learn on light/low. Effort reaches Claude Code as `--effort`, Codex as `model_reasoning_effort`.
- The factory's general norms are in every role's system prompt, no longer repeated in briefings. On Claude Code
  2.1.281+ a run starts as its role's agent (`--agents` file, `--agent factory-<role>`); `factory start` and
  `pnpm dev` write each role to `~/.claude/agents/factory-<role>.md`. `factory doctor` warns on a global CLAUDE.md
  over 6,000 characters. `FACTORY_CLAUDE_AGENTS_MODE=append` and `FACTORY_CLAUDE_AGENT_FILES=0` turn these off.
- Tests: harness agents.test.ts, registry tiers, apps/cli start (agent files in its own Claude config). Unit 698,
  e2e:fake 81 green. Not run against a live CLI.

## Compact briefings, resumed sessions, Jev sees the change (0073, 0078)

- Replan briefings describe the old plan, reports and decisions as facts (no pretty-printed JSON) and tell the
  supervisor to converge; decide briefings carry the report as facts and the change's patch. `capBriefing` cuts the
  largest unprotected section, never the issue or the output.
- Worker and checker briefings are named sections; a resumed session gets only the fresh and changed sections
  (hashes on `run.started`).
- check.acceptance (catalog v2) sees the patch, cited files first. R5C accepts a task with nothing failed, every
  criterion claimed and every Jev answer in the supervisor band when the checker verifies the merged work.
- Tests: engine (resume, cap, R5C), sections, orchestrator replan sections, workspace diffExcerpt, jev state. Unit
  716 and e2e:fake 81 green.

## Check cache, tracker cache, usage limits, slots and the ledger (0074–0077)

- Command checks that pass on a clean tree are kept in `check_cache` (project, tree, command) and not run again on
  that tree (integration after a one-task plan, bisect probes); after the first required failure the rest are not
  run (`skipped`, never counted as failures). Checks get the agents' filtered environment, run in per-project lanes
  and stop with the task.
- Tracker clients are wrapped in `CachedTracker`: an issue is read once and kept until an intake event, a newer
  listing, or a write of the factory's own changes it (15 minutes at most). GitHub polls ask once which issues
  changed and re-read only those; a poll that moved nothing writes no cursor event.
- A usage limit stops every run on the harness from starting (supervisor, analyst, investigations, checker, Jev
  fallback, conversations): the job is sent again for the reset instead of failing or escalating. The limit is
  stored in `harness_limits` and read on start.
- Harness slots count supervisor, checker and other non-task runs. A replan that returns the plan it replaces is
  rejected once, then goes to a person. The nightly cleanup prunes run logs of items settled 30+ days ago, old poll
  cursors and old cache entries; index `events (task_id, type, id)`. Tests run under one temporary root per run.
- Migration 0009 (with its down file). Tests: checks (cache, first failure, optional, env), trackers cached,
  orchestrator efficiency.test.ts, db table list.

## autofactory 0.10.0

Decisions 0070–0078: HTTPS with Caddy from install.sh. Each role has a model tier (opus, sonnet or haiku) and an
effort, and runs as a Claude Code agent definition (`factory-<role>`, also synced to ~/.claude/agents). Briefings are
compact sections, and a resumed session gets only the sections that changed. Jev and the supervisor judge the patch
itself, and replans converge. Checks are cached by tree and command and stop at the first required failure. Tracker
reads are cached until the issue changes. A usage limit pauses every run on that harness until the reset, and the
limit survives a restart. Check runs take lane slots, and the ledger prunes old run logs and poll cursors.

## One liaison per conversation (0079)

- `interact` jobs run in a lane per work item (or per thread that names no item), one at a time. Each run answers
  every message marked `waiting` in that conversation in one reply with at most one action; the latest message
  decides, and the reply goes where it was written. A message that arrives during a run gets the next turn.
- Migration 0010 (`channel_messages.liaison`, with its down file). Tests: orchestrator liaison-turns.test.ts.

## Approval rules (0080)

- `tools.ask` in a role: Claude Code rules a person approves first. Each becomes a `PreToolUse` hook (the rule as
  `if`) that defers a matching call in a task run, or denies it in a run that cannot wait. The run ends `deferred`,
  the task is `held`, and the issue, the item's channels and the console's approvals card ask people.
  `/factory allow [task]` or `/factory deny [task] [reason]` (or Allow once / Decline) makes it ready; its next run
  resumes the session with no prompt and the decision in `approvals.json`.
- Codex runs of a role with ask rules fail at once. Container runs of Claude now share one sessions folder, so a
  later run resumes a session (rework and approvals alike).
- Migration 0011 (`tool_approvals`, `task_state.held`, `run_status.deferred`, with its down file). The fake Claude
  runs the hooks from `--settings`. Tests: harness approvals, engine machines, e2e fake approvals.test.ts, and a
  live test (real Claude Code 2.1.326: `Bash(touch:*)` deferred, then run after an allow in the same session).

## No GitHub login in an agent's reach (0081)

- The binding's token no longer sits in the clone's remote URL (where every worktree and container could read it):
  the factory's own git commands get it from a credential helper and process variables; old clones are cleaned on
  the next fetch.
- Agents get no `GH_TOKEN`/`GH_CONFIG_DIR`. A local run's `gh` is a shim that posts to the orchestrator's loopback
  `/internal/gh` with a per-run capability; the broker runs read-only `gh` commands with the operator's login in the
  run's folder and refuses writes (`api` only as GET or a GraphQL query).
- Tests: workspace credentials, harness and orchestrator gh-broker, a live test through real Claude Code.

## What the factory remembers stays tidy (0082)

- A weekly `factory:preferences` job (Mondays 09:30) has the supervisor review a project's active preferences when
  they changed since the last review: `merge` (several that say the same thing become one new P-n) and `supersede`
  (a newer one reverses an older one). Code applies only valid proposals (active numbers, each once, older-then-newer,
  at most 10) and records why each one was retired (`preferences.retired_reason`, migration 0012).
- One internal issue lists the changes; `/factory restore P-n` or Restore in the console's new Preferences card
  (Settings) undoes one. The card warns when more are active than briefings carry.
- Tests: orchestrator preference-review (unit), the scheduled job through the fake harness (e2e).

## A worker can wait (0083)

- `work_report.wait` (`{ minutes, reason }` or null): a `blocked` report that sets it moves the task to the new
  `waiting` state with a timer (table `timers`, migration 0013) instead of to the checks. The issue gets one comment
  with until when and why; the board shows "Waits until …".
- The schedules loop fires due timers (or `/factory wake [task]` earlier); the task is ready again and its next run
  resumes the session after a note that the wait is over. 5 minutes to a day per wait, at most 3 per task; stopping
  or replanning cancels the timer.
- Tests: engine transitions, `waitOf`, fake e2e (fire, wake, cancel, cap).

## How loud the factory is (0084)

- `GET /api/projects/:id/noise?days=` and a "How loud" card on the Monitor: messages to people (and per item), asks
  answered by a person within a day, reminders answered, and what became of each proactive feature's issues. Read from
  the outbox, channel messages, events and work items; no new tables.
- Follow-up proposals and default-branch bug issues go quiet after their newest three settled issues were all
  unwanted (`proactive.quieted`); Resume on the card starts the record over. Proposals carry a
  `kind=proposal from=<item>` marker so the work item made from one is found.
- Tests: noise (unit), watchers and main-health quiet paths, console API.

## Leases, not guesses (0085)

- Every pg-boss queue has a job heartbeat (a minute since 0086; existing queues are updated at start): a dead
  process's jobs fail in a minute or two instead of holding their keys for hours.
- Runs hold leases (`runs.lease_owner`, `lease_until`, renewed every 10 s); kills are requests in the database
  (`kill_requested_at`) that the holding process acts on. Lanes (one liaison per conversation, per-project shares,
  the merge worktree) hold slots in `lane_leases` (migration 0014).
- Boot recovers only lapsed jobs and runs; the stall check reads leases and waits one lease period, not two minutes.
- pg-boss `groupConcurrency` was measured and rejected (a snapshot count; up to six of one group at once).
- Tests: leases, lanes across two owners, job heartbeats, recovery of live vs dead work, fake e2e stall and restart.

## What a review of 0079–0085 found (0086)

- A review of 0079–0085 found ways around three of their boundaries; each was reproduced, then fixed:
  - **gh broker:** it now parses gh's way from a per-command flag allowlist. The command comes first; there are no
    hosts or URLs, no `@file` fields and no GraphQL mutations. It runs in its own folder with `GH_REPO`.
  - **The factory's git:** the login goes only to network commands, and only for the remote's host. Hooks and
    fsmonitor never run; config an agent wrote is removed first; the factory's secrets are kept out of git's
    environment.
  - **Approval hook:** the code and decisions are in the hook's command, read once at start, and it fails closed.
    Decisions name the call (`#ref`), and stale or second ones are refused. It needs Claude Code 2.1.326.
- Also fixed:
  - the console's liaison lane;
  - preference reviews: the trigger, the cursor, merged dates, restored preferences left alone;
  - refused waits and timers;
  - noise: only a person's ending is unwanted; tracker comments counted once; merges count as answers;
  - leases: the database clock, only held lane slots renewed, a dead-run sweep every half minute, release on stop,
    a one-minute job heartbeat.
- The fake Claude reports 2.1.326 (the approval rules' minimum).


## autofactory 0.11.0

Decisions 0079–0086. These follow Anthropic's "Building always-on agents":
- Each conversation has one liaison, which answers the messages that piled up in one reply.
- A role's ask rules hold a call until a person allows or declines it.
- Agents hold no GitHub login: gh reads go through a read-only broker, and the push token stays with the factory's
  own git.
- A weekly review keeps learnt preferences tidy.
- A blocked worker can wait on a timer.
- The Monitor shows how loud the factory is, and unwanted proactive features go quiet.
- Jobs, runs and lanes hold leases, so several worker processes can share one database.
- A review of all seven (0086) closed bypasses in the gh broker, the factory's git and the approval hook.

Approval rules need Claude Code 2.1.326 or later.

## A lost job is not a queue error (0087)

- `job <queue>/<id> lost its heartbeat while it ran` is gone. A job whose claim pg-boss gave up while its handler ran
  is reported at most once a minute per queue: with pg-boss's reason and how long it ran, as a warning (debug for
  `tick`). Nothing is reported while the queue stops, which 0086 logged as an error each time.
- Tests: queue (a claim taken by another process is reported once; a stop with a job in hand is not; the logger's
  rate, levels and messages).

## autofactory 0.11.1

Decision 0087: a job whose claim pg-boss gave up while it ran is no longer logged as a queue error. A lost `tick` is
debug; other queues warn at most once a minute with pg-boss's reason; a stop logs nothing.

## autofactory 0.11.2

Decision 0088 keeps the existing execution boundaries and replaces whole-task retries after an exhausted report repair with escalation.
The report repair uses the same session, limited tools, the remaining CLI budget and at most two minutes.
The planner asks for only the work needed for the requested result, and GitHub CLI failures include the process outcome.
The Windows package also includes embedded database startup and console stream shutdown fixes.
Verification passed in 141 targeted unit tests and two fake end-to-end cases covering one bounded repair and the ordinary issue-to-PR path.
The full Biome check and three focused TypeScript checks passed on Windows.

## autofactory 0.11.3

The first live attempt on GH #29 stopped after one invalid plan repair and recorded $1.4728 of run cost.
The Claude prompt and the bounded repair now include the exact response schema for providers that return text JSON.
Small, low-risk questions use lower planning effort, and question workers run read-only and answer through the issue comment.
Fifty-five targeted unit tests and the question-to-comment fake end-to-end case passed.

## autofactory 0.11.4

The GH #29 analyst collected the evidence but returned a text answer in plan mode, and its repair returned the schema itself.
Deadline wrap-up and repair now use tool-free report turns in normal permission mode with the remaining budget.
The repair prompt includes the previous text as evidence, and small question plans request only the evidence the issue needs.
The focused unit suites and the fake issue-to-comment case passed, including recovery from an initial text answer.

## autofactory 0.11.5

Question acceptance and consistency judgments now identify the deliverable as a read-only answer and evaluate its evidence against the stated criterion.
Supervisors use the same evidence standard when reviewing a question.
Question decisions use the ledger briefing without tools and have a three-minute limit.
Pause prevents a cancelled decision from starting another paid recovery.
The fake issue-to-comment case verified that both acceptance and consistency requests carry the answer-only flag.

In the live GH #29 run on November 24, 2026, the final supervisor decision used the three-minute limit and completed in about 15 seconds.
The work item reached done and the tracker delivered the GitHub answer on its first attempt.
The ledger recorded $8.0693 across all attempts and $0.4736 after resuming on 0.11.5.
The answer verified that the remote and local default branch matched at commit 67a802a001ad9a004df1c214b0d3202b1228eab2 and that the commit had no tracked files.

## autofactory 0.11.6

The feature playbook gates cross-layer implementation on a review of the committed contract against the specification and issue.
The old fake tracker flow accepted a conflicting contract and let both developers start.
The regression holds both developers until the architect fixes the cited requirement.
Steps in the same task cycle serialize across workers, and successful investigations can be reused for the same commit and request.
Act measures progress with acceptance evidence instead of changes to the Git tree alone.
Check results distinguish missing execution from passing checks, and a test runner reporting zero tests cannot pass the test check.
The 120 targeted unit tests and 11 focused fake end-to-end cases passed, including a duplicate Act delivery and a cached investigation replay.
See [decision 0089](decisions/0089-contract-alignment-and-evidence.md).

On November 24, 2026, the local 0.11.6 package was installed globally and verified against the packaged CLI and the running health endpoint.
GH #35 resumed its existing plan after the restart, and the scheduler launched a new backend run for its paused content-engine task.

## First output checkpoint

GH #35's resumed backend attempt ended without a content engine change or a usage receipt after prolonged investigation.
Factory came back on the same workspace after the host reboot and escalated the interrupted task.
Writing tasks now get a Git-backed first output checkpoint and a bounded report turn, even when the project has no execution checks configured.
Claude Code writing tasks are told to use `Read` before writing an existing file.
The recovery decision distinguishes interrupted attempts with unrecorded usage from confirmed zero-spend failures.
The 84 targeted unit tests and three fake end-to-end cases passed.
See [decision 0090](decisions/0090-first-output-checkpoint.md).

## autofactory 0.11.7

Tasks now generate a complete TODO plan before implementation, validate coverage and scope, and independently review its behavioral coverage.
The orchestrator executes bounded steps, checks the actual work, and records each verified report and Git checkpoint.
Retries can resume the first unverified step within the same task cycle.
Rework generates a fresh plan using the task feedback, and every task still passes its existing final acceptance checks.
A required TODO check prevents acceptance while steps remain unverified.
The console displays the execution TODO, evidence review and commit for the selected task.
The targeted unit and fake end-to-end checks cover incomplete coverage, weakened plans, rejected evidence, checkpoint recovery, contract gates, Codex role rules and routed findings.
The 74 targeted unit tests and 13 targeted fake end-to-end cases passed, including a real orchestrator restart within the fake stack.
Backend and console type checks, the console production build and repository Biome checks passed.
See [decision 0091](decisions/0091-task-execution-plans.md).

On November 24, 2026, the local 0.11.7 package was installed globally and matched the running health endpoint and bundled CLI.
GH #35 was retried on the existing workspace, and its new backend attempt began with `Mode: task TODO plan t3`.
The project's existing npm test, typecheck and build scripts were enabled as Factory checks before the retry.

## autofactory 0.11.8

The live GH #35 attempt produced eight TODO steps but also requested an investigation through a supervisor-only Plan branch.
Task planning now returns structural and semantic exit-gate failures to the agent with its rejected proposal and concrete review findings.
TODO execution also repairs missing evidence, failing checks and rejected evidence reviews within the same task run before advancing.
Corrections preserve scope and verified work, use the existing task budget, and stop on repeated unchanged failures or after two corrections.
External permission, environment, scope and delegated findings retain their existing routing.
Every role receives explicit entry, exit and internal correction rules in its shared harness instructions.
The monitor displays gate feedback before a plan is accepted and after execution failures.
Git attributes preserve the repository's LF formatting across Windows checkouts.
The ten focused unit tests and eight TODO end-to-end tests passed.
Four additional end-to-end regressions passed for approvals, routed findings, Codex deny rules and the contract gate.
The contract regression caught and verified a correction to estimate validation at an exact task allocation boundary.
Backend and console type checks, the console production build and repository Biome checks passed.
See [decision 0092](decisions/0092-agent-entry-exit-gates.md).

## autofactory 0.11.9

The restored GH #35 supervisor made no model response while its configured localhost gateway was offline.
Claude Code emitted repeated API retry events that the monitor did not display.
The harness now publishes these retries and fails provider admission after three initial request failures without model output.
It skips report and schema repair turns against the unavailable provider, and ENV routing prevents another supervisor call against the same outage.
Transient recovery and retries after productive output retain normal execution.
Supervisor briefings no longer describe an unrequested failure classification as proof that nothing failed.
The 111 harness and Act unit tests and the provider admission end-to-end regression passed.
Backend type checking and the packaged console build passed.
See [decision 0093](decisions/0093-harness-provider-admission.md).

## autofactory 0.11.10

The live plan reviewer returned an empty placeholder rejection, and a completed signature-probe step reported a parent-level partial wait.
Review deliverables now pass a semantic exit gate in the common CLI harness and correct invalid feedback within the reviewing session.
Caller-defined exit rules also correct completed-step status and wait contradictions within the worker's session.
Command-only intermediate TODOs retain global test results as informational; test-proving steps, final TODOs and final acceptance still require real tests.
The ten role templates now define their inputs, completion evidence and scope-specific correction rules.
Assigned MCP servers enable their tool namespace automatically while explicit denials and tool-free phases remain effective.
Architect seed permissions permit edits authorized by the assigned task.
The 83 targeted unit tests and all eleven TODO end-to-end regressions passed.
Backend type checking, repository lint and the packaged console build passed.
See [decision 0094](decisions/0094-role-output-exit-gates.md), [decision 0095](decisions/0095-role-and-step-prompt-contracts.md) and the [effective role audit](reviews/2026-11-25-agent-prompts.md).

The local 0.11.10 package was installed globally and its bundle hash matched the staged release.
The health endpoint confirmed 0.11.10 with a healthy database.
All ten runtime role prompts were published and verified through the API while preserving existing effective authorization and budget settings.
GH #35 recovered its interrupted task from the existing ledger after the host restart.

## autofactory 0.11.11

GH #35 t3 spent twenty tool-free calls and three attempts on its first step without a verified checkpoint.
The step briefing, tool-free report and repair now use the same current-step criteria.
Interrupted report repairs retain the unverified evidence for the next attempt and record the deadline failure.
The planner schema constrains project-level branches, and step paths may safely narrow to files, subtrees or a read-only probe.
The decision supervisor reads the task worktree directly.
The 62 focused unit tests passed, including the reproduced wrap-up scope failure and repair timeout.
The eleven fake TODO end-to-end scenarios passed and the three affected integration scenarios passed again after constraining the plan schema.
See the [t3 incident timeline](reviews/2026-11-25-t3-stall.md) and [decision 0096](decisions/0096-todo-scope-and-decision-context.md).

## autofactory 0.11.12

Current-step execution receives the approved assignment, relevant findings and concise handoffs without the parent's historical gate failures.
A timeout retains older evidence for the same step, and Act compares independently verified step keys before another retry.
A checked candidate survives interrupted verification so the next attempt can resume the review against the same clean commit.
The first-output checkpoint fits within the step deadline and recognizes a successful declared probe.
Claude's empty wait object now maps to the domain's null timer and incomplete usage is marked in the run and console.
The regression scenarios cover repeated timeouts, interrupted verification, actual blocking questions and unchanged acceptance gates.
Type checks, lint, packaging and 130 targeted unit tests passed.
See [decision 0097](decisions/0097-step-evidence-and-retry.md).

## autofactory 0.11.13

The worker and the independent reviewer can inspect bounded command results from the same step, including the invocation that produced each result.
A malformed completed report with a wait can be recovered once on a clean unchanged base before paying for another implementation turn.
A later partial attempt supplies its missing criteria and conflicting observations.
A tester can return an out-of-scope finding with a failing check to the file owner, who now sees the check's log tail.
The real #35 transcript replay recovered three command results, including the eight-signature probe.
See [decision 0098](decisions/0098-observed-step-commands.md).
At the exact issue budget, a stopped child plan previously reached Act as a reviewer report and exhausted the Act job's retries.
The failure path now passes only an explicit report, and Act validates stored output from interrupted older runs.
The budget regression reached R1 after four finding reopens and left no failed Act jobs.

## autofactory 0.11.14

A live recovery report renamed the original AC1 criterion to AC1-1, AC1-2 and AC1-3 and exceeded its deadline during repair.
The step's WorkReport schema now enumerates the original criterion IDs before generation.
Semantic repair feedback names missing claims and unknown IDs, including repeated parent IDs.
Windows scratch guidance supplies a native path that file tools can use directly and explains shell conversion and project dependency resolution.
The five TODO unit tests, 41 harness tests and the report recovery end-to-end regression passed.
Type checking, lint and npm packaging passed.
See [decision 0099](decisions/0099-current-step-report-ids.md).
Minor findings preserve the first-output checkpoint and the supervisor receives the current approved TODO from the event ledger.
Retry lookup also retains incomplete legacy reports whose parent run was stored as succeeded.
The legacy-report regression and five targeted execution and routing regressions passed.
The complete 0.11.13 TODO, findings and team suite passed all 24 scenarios.
The live run verified s1 at 21:34 and automatically escalated at 21:45 after s2's no-output checkpoint and an interrupted supervisor decision.
See [decision 0100](decisions/0100-first-output-and-step-decisions.md).

## autofactory 0.11.15

Every assigned agent receives the shared issue plan and its own execution TODO memory as JSON.
The shared document records the objective, ownership, dependencies, current task states and verified TODO counts.
Each task document retains its complete execution plan, step states, verified evidence and latest blocking report.
A compact shared view and both document paths accompany every invocation.
State transitions publish memory through a transactional queue, and TODO events refresh it before the next step.
Advisory locks serialize publishers, revision-specific documents preserve consistent references, and atomic replacement protects readers from partial JSON.
The container receives the memory directory through a read-only mount.
The recovery regression verifies current state, private evidence, concurrent publication and rebuilding missing memory from the ledger.
The 34 focused unit tests passed.
See [decision 0101](decisions/0101-shared-plan-and-agent-memory.md).
The 28 related end-to-end scenarios passed across the isolated runs, including authorization resume and cancellation.
Three fixture-specific approval waits now use the suite's standard state wait after observed 33-second runs exceeded their old 30-second cap.

## autofactory 0.11.16

Invocation entry now names the candidate working directory, time allowance and first-output checkpoint.
The entry briefing directs implementation steps with test criteria to start from the smallest relevant behavior test.
A retry receives the current TODO's previous observations, missing evidence and questions without requiring another file search.
The full shared plan and per-agent JSON remain available for detailed reads.
The missing entry-context regression was reproduced before the fix, and the three execution-context scenarios passed.
The five TODO unit tests, type checking, lint and npm packaging passed.
The deferred authorization resume regression also passed.
See [decision 0102](decisions/0102-invocation-entry-context.md).

## Optional console login

Console and API login are disabled when `FACTORY_ADMIN_TOKEN` is unset or empty.
A configured token preserves the existing bearer and session cookie authentication.
CLI initialization no longer generates an admin token, and startup prints sign-in links only when login is enabled.
Existing tokens and explicit empty settings survive initialization and restart.
The 46 focused environment, HTTP and CLI tests and both browser login regressions passed.
Type checking and lint passed.
See [decision 0103](decisions/0103-optional-console-login.md).

## autofactory 0.11.17

Agents can execute an assignment directly or choose a persistent execution plan through one tool-enabled entry turn.
Direct execution keeps original-criterion validation, Factory checks and acceptance without mandatory TODO or internal review calls.
Chosen plans retain coverage validation, semantic review and independently verified checkpoints.
Default role skill bindings are empty, user-selected names remain unrestricted, and the console discovers newly supplied skills without restarting.
Existing published user configurations remain authoritative.
Default prompts use concise EARS requirements, outcome-based specs and executable test cases without prescribing application filenames or layouts.

Execution sessions resume for unchanged contracts and steps, including across supervised rework, with their cumulative cost used as the billing baseline.
Uncharged missing-session lookups can fall back to fresh execution while preserving recorded work and evidence.
Stable semantic hashing avoids JSON property-order differences after a database round trip.
Independent reviews remain isolated and explicit approvals resume the held authorized session.
Historical verification facts remain in JSON memory without satisfying a new cycle's completion gates.
Legacy mandatory TODOs remain historical records and no longer appear as an active execution requirement.

The reproduced stall regression now rejects TODO removal as progress without new verified candidate contents.
The 165 focused unit cases passed across the harness, registry, engine, API and task execution groups.
All 18 task execution scenarios passed across the full run and targeted reruns after fixing session identity.
The five approval scenarios, provider-admission scenario and two browser monitor scenarios passed.
Type checking, lint and npm packaging passed.
See [decision 0104](decisions/0104-adaptive-execution.md).

### Live GH #35 observation on 0.11.17

The globally installed bundle matched the staged package and reported version 0.11.17 with a healthy database.
The official retry command resumed the existing issue without editing its application files or assignment manually.
The first direct attempt ran from 11:00:13 to 11:13:30 on November 26 and still produced no repository changes.
Its recorded usage was 146,622 input tokens, 15,290 output tokens and $0.7928, marked incomplete.
The supervisor returned rework instructions at a recorded cost of $0.3949.

Cycle 4 resumed the same native execution session, b6820207-e540-4d5e-9dc2-90e39eb16180.
It created its first implementation file at 11:22:30 and completed its report at 11:37:04.
Observed tool results established 60 passing tests and exit code zero for tests, type checking and build.
The Factory committed the candidate and routed two contract findings back to the architect through F1.
The backend entered pending cycle 5 while the architect reworked the contract; the issue had not completed acceptance.

The second worker recorded 12,502,502 input tokens, 173,618 output tokens and $11.0616.
These are Factory and CLI records, not an independent reconciliation with provider billing.
The live run demonstrates preserved execution context and actual implementation progress, while token efficiency remains unresolved.
The existing assignment still uses an older published role version, and its configured ceiling is 300 minutes and $500.
Passing fake scenarios must not be presented as proof that these live convergence problems are solved.

## autofactory 0.11.18

GH #35 escalated after the architect completed its corrections because contract alignment rejected evidence above 48,000 bytes before invoking a reviewer.
The architect's engineering checks had passed; the rejection came from the Factory evidence-delivery limit.
Large specifications and contracts now reach the reviewer in full through a read-only committed evidence artifact.
Original paths and source line numbers remain available, and the existing review schema, budget and acceptance rules still apply.

Retrying an unavailable contract review can reuse a successful unchanged candidate and its report.
The recovery checks the task cycle, role version, harness, commit and clean working tree, and records a zero-cost attempt with its source run.
Normal engineering checks, alignment review and acceptance execute against that attempt without another architect invocation.
Dirty or changed candidates continue through normal validation.

The old size rejection was reproduced in two end-to-end cases before the fix.
All seven multi-agent scenarios passed, including large-document recovery, dirty-candidate handling, small and large contract conflicts, Codex restrictions and Linear.
The 133 targeted unit tests, type checking, lint and npm packaging passed.
See [decision 0105](decisions/0105-large-contract-review-recovery.md).

## autofactory 0.11.19

The first live 0.11.18 retry reused the architect's candidate at zero worker cost and read the entire 75,703-byte, 1,117-line evidence artifact.
Its reviewer then inspected implementation files and timed out, exposing scope expansion from the generic role and producing task's context.
Independent contract review now receives explicit operation instructions and a matching report-continuation scope.
Producer task memory is excluded from its prompt, and large-document review runs in a separate read-only evidence repository with its own Git root.
The existing review budget and requirement-alignment rules remain unchanged.

The five targeted end-to-end cases passed across Claude Code, Codex, unchanged and dirty candidates, and small and large requirement conflicts.
The 141 targeted unit tests, type checking, lint and npm packaging passed.
See [decision 0106](decisions/0106-independent-review-context.md).

## autofactory 0.11.20

The live isolated contract reviewer read only the committed document evidence but was still interrupted by a hidden 180-second classification profile.
Contract alignment now honors the reviewer's published model tier, effort, time and cost resources within the existing work-item and daily caps.
Its operation instructions treat that budget as a ceiling and require a verdict as soon as the evidence supports one.
Retries retain the unchanged architect candidate and repeat its checks rather than buying another implementation run.

The budget regression first reproduced a 180,000ms request instead of the published 1,020,000ms.
The 141 targeted unit tests and five targeted end-to-end cases passed, covering both harnesses, unchanged and dirty candidates, and small and large semantic conflicts.
One conflict scenario exceeded the suite's 120-second total test deadline; its isolated rerun passed with every task accepted, and the scenario now has an explicit 180-second total deadline.
Type checking, lint and npm packaging passed.
See [decision 0107](decisions/0107-published-review-resources.md).


## H00 - Cost observations without execution limits

Status: implemented; live wildcode acceptance is running.
See [ADR 0108](decisions/0108-observe-cost-without-limiting-work.md) and the [verification record](verification/h00-cost-observation.md).

Project, work-item and role monetary values now remain accounting references across scheduling, planning, worker TODOs, investigation, checker and report recovery.
Factory does not generate a monetary CLI ceiling or stop a zero-priced or incompletely accounted attempt.
Legacy cost blockers recover once from verified provenance, in a transaction with their queued work.
Pauses, stops, held calls, permissions, invalid reports and concrete provider failures retain their own handling.
Repeated findings and supervisor recoveries use existing evidence-based standstill checks, and child steps retain current recovery instructions and denied-tool feedback.

An earlier complete unit run passed 906 tests before the final recovery refinements.
Subsequent targeted runs passed 76 Act tests and four recovery database tests, including concurrent recovery and inactive-plan exclusion.
Thirty-three distinct fake E2E cases passed across the recorded focused runs; this is not a claim that the entire fake suite passed in one final run.
The console's 13 Playwright tests, additional cost-reference screenshot inspection, installed npm package, type checking, lint and build passed.
A later unit run exposed a timestamp-sensitive preference fixture; it now assigns the scenario's explicit chronological dates.
The user then cancelled unit testing and requested direct wildcode testing, so the final complete unit rerun and remaining fake cases were stopped.
No final all-unit-green result is claimed after that instruction.

Claude Code 2.1.325 completed an isolated clamp implementation with six independently rerun tests passing.
Its cost reference was $0.0001, recorded cost was $0.3517, and argv contained no Factory monetary ceiling.
The [saved live receipt](verification/h00-live-claude.json) contains the report, argv and observed verification.
Codex live authentication returned 401, so no real Codex success is claimed.

At the user's request, the current source CLI started the existing wildcode home at E:/ai/open/wildcode/workspace without changing the globally installed package.
GH #35 retained its accepted specification and frontend and its existing backend candidate.
The normal budget command set its work-item reference from $150 to $0, and the normal retry command resumed its actual architecture work.
At recorded spend $96.7669, it entered in_progress and generated real contract and type corrections.
The worker log records budget_policy=observe_only and item_reference_usd=0, with no max-budget-usd in its new invocation.
At 22:48 the actual tool result recorded typecheck, build and test exit codes of zero, with 33 tests passing across seven files.
The architecture worker continues its executable contract checks; the whole issue has not completed independent verification or final acceptance yet.
The old home still explicitly contains a nonempty FACTORY_ADMIN_TOKEN, so its login requirement remains enabled despite new installations defaulting to no login.
H01 and later candidate iterations have not been implemented.


## H00 live follow-up - 2026-11-27

The previous wildcode architect invocation completed successfully at a recorded cost of $14.8848 while its work-item reference remained zero.
Independent contract review ran at $0.9957 and returned two actionable findings concerning book-source metadata and chapter-start anchors.
The new architecture attempt was interrupted when the service stopped, with its prior candidate commit c60d20a preserved.

The live restart exposed an H00 recovery regression: standstill comparison treated a dead-process interruption as a completed ineffective attempt and sent it to a supervisor investigation of old TODO evidence.
Act now excludes orchestrator_restart and run_lost from that comparison while preserving ordinary failed-run progress checks.
The real work item recorded R2 retry from preserved evidence and restarted architecture work on cycle 5.
The resumed run 01a21a77-ae6b-73fb-980d-02acb746c583 started at 08:46:20 local time with item_reference_usd=0 and recorded total spend $112.6474.
Accepted specification and frontend tasks remain accepted.
No unit tests were run for this follow-up, following the user's instruction; the changed file passed the scoped static check, and verification used the actual service, queue, task transitions and CLI.
The issue still needs its remaining contract corrections, dependent work and final acceptance.

## Fresh wildcode reset and installed runtime fixes - 2026-11-27

The user cancelled the old #35 execution and requested a clean installed run.
All old issues were deleted and PR #42 was closed; GitHub retains its closed PR record.
New #43 preserves #35's exact original title and body.
After the user deleted the project directory, only Factory configuration was restored and a new database, clone, binding and work item were created.
The console now accepts requests without admin-token login as configured.

Real planning exposed a credential-file read and transcript leak, followed by an idle planning state after pause and resume.
The fixes add absolute built-in file-read guards, run-record redaction and phase-specific resume effects.
Delayed cancellation jobs now exclude runs started after the cancellation transition.
See [ADR 0109](decisions/0109-protect-factory-credential-records.md), [ADR 0110](decisions/0110-resume-interrupted-work-item-phase.md) and the [fresh-run record](verification/2026-11-27-clean-wildcode-start.md).
The real Claude Code credential fixture passed and affected local records were scrubbed.
The exposed credential still requires revocation and re-authorization.
Installed 0.11.24 matches the locally packaged CLI bundle by SHA-256.
The real resume queued a supervisor directly, and replaying the older pause job cancelled zero runs while the same new supervisor continued planning.
The console opened without login; the new run's settings include the credential denies and its transcript contains no known configured secret values.
No unit tests were executed during this follow-up.
The current website issue still requires actual implementation and final acceptance.
An orphaned CLI left by the earlier interrupted package replacement was matched to its failed run and stopped without touching the current planner or unrelated applications.
Available virtual memory recovered to approximately 1.7 GiB after that cleanup.
Native Claude project memory outside the Factory home still contained old issue #6 notes, so the affected planner was paused before archiving all 19 native session directories for this exact workspace.
The latest planner started in a newly created native session with the old memory absent and exactly one native session transcript present.

## autofactory 0.11.25 - Preserve native Claude Code context

Factory main sessions now retain the installed CLI's native system prompt and append the shared Factory norms, role instructions and scratch guidance through `role-prompt.md`.
Their named agent definitions have empty prompts and no memory override, and modern resumes rebuild the prompt instead of retaining an earlier replacement snapshot.
See [ADR 0111](decisions/0111-preserve-native-claude-context.md).

Windows command resolution also needed correction: the version probe found npm Claude Code 2.1.325 while raw spawning selected standalone 2.1.201.
Both detection and execution now resolve the same PATH-selected official package binary.
The real version-only reproduction now reports 2.1.325 from both paths.

Native CLI and Factory adapter verification used the actual wildcode specification worktree, the Analyst role and the operator's model configuration.
Recorded request shapes prove that the native 5,579-character core system instruction block is an exact prefix of both the initial and resumed Factory requests.
The native built-in tool sets match, and both paths used Read, Write and Edit; Factory also invoked Skill.
The same session continued its file revision and accepted an updated role-only marker in a focused transport check.
The [sanitized receipt](verification/native-claude-context-2026-11-27.json) records hashes and observations without copying the native system prompt.

The first broad comparison was not byte-identical: the native run omitted a requested blank line and the first broad resume ignored a report-marker instruction, despite that instruction being present in the recorded system context.
Semantic file behavior matched, and the focused context check returned the marker correctly.
These observations do not establish identical stochastic outputs or guarantee instruction compliance.
Operator MCP services that the Analyst role does not grant remain excluded.

Repository lint, type checking, production build and npm packaging passed.
No unit suite was run, following the user's instruction.
Installed 0.11.25 matches the packaged bundle, and the real issue #43 was resumed through its normal command.

## autofactory 0.11.26 - Continue issue #43 without redundant investigations

The live service stopped after PostgreSQL failed shared-memory allocation with Windows error 1455.
The existing database was recovered and the same work item resumed; its data was not reset.
Current host resource availability permitted restart, but no permanent host-memory fix is claimed.

The real T1-spec task had remained in `deciding` after three supervisor outputs selected acceptance while carrying investigation objects whose requests said that no more investigation was needed.
Factory dispatched those objects before honoring the final action and launched unnecessary tester and Analyst work.
The decision contract now provides an explicit `investigate` action, and only that action can dispatch an investigation worker.
Final decisions reach Act with their unused investigation field normalized to null.
Failed-check acceptance guards remain unchanged.
See [ADR 0112](decisions/0112-explicit-investigation-action.md).

Installed 0.11.26 matches the packaged bundle, and the actual issue resumed through its normal command.
Supervisor run 01a21b2d-c5e2-72e3-9ece-e5095c09ac35 selected acceptance, T1-spec became accepted, and T2-contract started automatically.
The [live receipt](verification/issue43-explicit-decision-2026-11-27.json) records the prior ambiguous outputs and the real state progression.
Type checking, repository lint, production build and packaging passed; no Factory unit suite was run.
The website's implementation and final end-to-end acceptance are still pending.

## autofactory 0.11.27 - Distinguish new contract findings from a repeated standstill

The real T2-contract task reached cycle 3 and the console showed an NP2 escalation.
The latest review confirmed the preceding import-limit and title-input fixes but reported different contract contradictions.
Progress marks retained requirement IDs without concrete contract findings, and the comparison only recognized a strict reduction of failed checks or criteria.
Replacing resolved defects with newly established blockers therefore inherited the earlier standstill.

Contract finding files and titles now join the existing finding fingerprint without using unstable line numbers.
Routed findings are retained alongside them, and unchanged findings still follow the existing standstill rules.
Failed required checks still prevent acceptance.
See [ADR 0113](decisions/0113-distinguish-contract-blockers.md) and the [live receipt](verification/issue43-contract-progress-2026-11-27.json).

Lint, the production build including TypeScript checking, and npm packaging passed.
Installed 0.11.27 matches the packaged bundle by SHA-256.
The normal retry command was accepted and the same issue returned from escalated to in_progress with an actual Architect run on Claude Code 2.1.325.
No Factory unit suite was run.
The next contract check and the website's final acceptance remain unverified at this milestone.

## autofactory 0.11.28 - Agent direction and continuous task evidence

Workers and coordinators receive references to complete ledger snapshots, and rework selects feedback from the latest checked attempt.
The agent chooses semantic recovery from the evidence while required checks still guard acceptance.
Seed feature and bug playbooks offer advisory strategies, and existing playbook files retain their configured enforcement.
Task execution and recovery respect a paused parent work item.
Real #43 ledger replay verified same-cycle feedback and complete historical review findings.
See [ADR 0114](decisions/0114-agent-direction-and-continuous-evidence.md) and the [pre-resume receipt](verification/issue43-agent-direction-2026-11-27.json).
The operator replaced the test issue with GH #54 before a website delivery was verified on #43.

## autofactory 0.11.29 - Release executable plans without redundant probes

The fresh GH #54 run spent over an hour in planning with zero tasks.
Three returned plans already contained tasks but carried an investigation explanation that said no probe was necessary.
Factory launched three redundant probes, and an empty no_change value caused another plan rejection.
Recorded plan outputs now pass schema validation with investigation cleared and blank no_change normalized to null.
Independent probes are reserved for a fact that prevents assigning any useful task.
Planning uses medium effort with an eight-minute invocation limit.
See [ADR 0115](decisions/0115-validate-completed-plans-before-investigation.md).

The live role configuration listed Write and Edit while the CLI used plan mode and explicitly denied both tools.
The installed console now displays the read-only mode and labels these saved rules inactive.
Browser verification confirmed the displayed mode and prevented adding Write to the control role's allow list.
Lint, the production build and packaging passed.
The installed bundle matches the packaged SHA-256, and #54 remained paused through restart until an explicit resume command.
The next supervisor invocation completed in 282.838 seconds and installed six tasks without launching a pre-plan investigation.
The backend bootstrap worker started on the same work item.
The operator then clarified that the Supervisor must be able to use Claude Code's native plan files.

## autofactory 0.11.30 - Keep native plan file tools available

An isolated real Claude Code 2.1.325 invocation in Plan mode created and edited its designated plan file with Write and Edit.
The Supervisor's native planning path no longer injects blanket denies for those two tools.
Published deny rules still take precedence.
A Supervisor configured with a writable workspace and an editing mode works in a detached checkout using its published rules.
The role editor explains both modes.
See [ADR 0116](decisions/0116-preserve-native-supervisor-plan-files.md).
Both permission paths passed with the real Factory Claude adapter.
The installed package matched its build by SHA-256.
The console showed the published Plan mode and its native plan-file behavior.
GH #54 resumed with the same six tasks.
The interrupted bootstrap attempt entered recovery and a new backend invocation started for the same task.
See the [GH #54 verification receipt](verification/issue54-supervisor-2026-11-27.json).

## Manage skills and MCP servers from Agents

The Agents screen discovers skills for the selected harness and gives the Factory skill and MCP libraries separate managers.
Users can create or import resources, bind them in role drafts, and delete them after removing active references.
Older role versions retain access to their retired resources.
See [ADR 0117](decisions/0117-agent-resource-management.md).

The browser scenarios cover both harnesses, library import and deletion, draft persistence, sample runs, publishing and the narrow-screen skill manager.
Registry, harness and console API tests cover runtime resolution, binary skill assets and deletion of resources referenced by role versions.

## Simplify the Agent log status

The Agent log shows “Live output” while Claude Code or Codex is running.
A browser test checks the live label, log entries and the completed transcript link.

## autofactory 0.11.31

Published the tested package to npm and verified that the latest tag points to 0.11.31.
The package passed lint, type checking and the npm install and startup test.
The registry integrity matched the tested tarball, and both global CLI commands reported 0.11.31 after installation.

## Select test scope before running a suite

Intermediate TODO probes defer the full suite when their acceptance criteria require no tests.
Behavior steps use changed test files for supported Node, Vitest and Jest commands, and uncertain scope retains the configured suite.
Final checks retain the full suite and reuse evidence for the same candidate and execution inputs.
TODO and final checks now share the same filtered environment.
The harness collects a report when a worker attempts a repeated-suite loop or reruns the full command on unchanged candidate inputs.
See [ADR 0119](decisions/0119-test-scope-and-repeated-suites.md).

## Shorter task execution and ten Claude Code slots

Low-risk single-area plans can use one implementation task with independent verification.
Factory supplies recorded command evidence to eligible direct tasks after checking their candidate.
Claude Code slots default to ten and are capped at ten across scheduling and settings.
Clarification posts include the complete question list in one message.
See [ADR 0118](decisions/0118-short-plans-and-factory-check-evidence.md).

## Resolve failed tracker write attention

Failed tracker write cards now offer Skip and Delete alongside Retry.
Skipping prevents automatic revival, and both actions retain an audit event and remove the attention card.
The browser scenario covers cancellation, successful deletion, reload persistence and a narrow viewport.
See [ADR 0120](decisions/0120-dismiss-failed-tracker-writes.md).

Release verification also corrected the CLI schema for nullable coordination fields while preserving historical reports that omit them.
Mock CLI version tests now use explicit adapter inputs, and prompt assertions follow the current execution guidance.

## autofactory 0.11.32

Published 0.11.32 to npm and verified the latest tag and SHA-512 integrity against the tested tarball.
The local installation uses that same tarball, and both CLI aliases report 0.11.32.
The installed bundle matches the staged package by SHA-256.
The local service restarted with a healthy database and the skipped-outbox migration applied.
GH #63 retained its five accepted tasks and remained in integrated verification after restart.
The live Monitor displays Retry, Skip and Delete on both failed tracker writes, and the configured Claude Code capacity is ten.
Release validation covered unit tests with targeted repairs, eight selected fake execution scenarios, four browser scenarios and the real npm installation and startup test.

## A product-focused Console workbench

The Console now uses a workspace sidebar, shared visual tokens and compact overview metrics.
Active pipeline stages receive more room, and actionable attention moves first on narrow screens.
Task plans show completion progress and dependency-ordered tasks, with long reports and acceptance detail available through disclosures.
Conversation content renders safe GitHub-flavored Markdown and scrolls with the page.
Settings categories retain draft edits while switching, and Runs support search.
Role selection uses a dropdown on smaller screens.
System fonts and a separate Markdown chunk keep startup independent of an external font request.
See [ADR 0121](decisions/0121-product-console-workbench.md).

Validation passed four renderer unit tests, all eighteen Console browser scenarios, type checking, lint and a production build.
The final mobile navigation and attention ordering adjustments passed three targeted browser scenarios.
The npm installation and startup test passed against the final tarball, including requests for the installed JavaScript, CSS and Markdown assets.
No execution-engine or database behavior changed in this work.

## autofactory 0.11.33

Published the Console workbench release to npm and verified that the latest tag points to 0.11.33.
The public registry integrity matches the tested tarball installed locally.
Both CLI aliases report 0.11.33, and the local service reports a healthy database after its graceful restart.
The installed Console JavaScript matches the staged asset by SHA-256.
Live desktop and narrow-screen checks confirmed the new layout and attention priority.
GH #63 was already done before the upgrade and retained all five accepted tasks afterward.

## Fixes from the wildcode live run (GH #78)

A live run on wildcode turned a real bug (GH #78, the reader keeping the scroll position between chapters) into
PR #80 in 23 minutes for $1.94, which a person approved and merged. Watching it, and a clean checkout of 0.11.34,
showed these problems, now fixed:

- A clean checkout did not build: `execa` was not declared for apps/orchestrator. 17 of 117 fake e2e tests were
  red, written for rules the supervisor decisions (0114), pre-plan probes (0115) and in-run repair (0119) replaced.
  Both pass again. A CI workflow (lint, typecheck, build, unit and fake e2e against Postgres 16) is in the pull
  request's description: pushing a workflow file needs a token with the `workflow` scope, which this host lacks.
- Agents left headless browsers running after their runs (five on that host, about 1 GB). The harness marks each
  CLI's processes and ends what is left when it exits ([ADR 0122](decisions/0122-end-processes-agents-leave-running.md)).
- The checker's criteria were judged without the checks or the patch, so the PR listed every criterion, `npm test`
  included, as uncertain ([ADR 0123](decisions/0123-judge-checker-criteria-with-the-merged-evidence.md)).
- `/factory approve` posted "done" while the PR was still open; the comment now says who merges it, and
  `merge_on_approve`, parsed but unused, now merges on approval ([ADR 0124](decisions/0124-say-what-done-means-for-the-pull-request.md)).
- Without Jev every criterion was its own supervisor run, 46% of the run's cost; a task's fallback judgments now
  share one call ([ADR 0125](decisions/0125-batch-fallback-judgments.md)).
- Binding verification no longer creates two scratch issues each time ([ADR 0126](decisions/0126-verify-sub-issues-without-creating-issues.md)).
- The doctor and setup wizard check that gh is signed in or has a project token ([ADR 0127](decisions/0127-doctor-checks-gh-login.md)).
- Only the default home writes `~/.claude/agents` unless told to ([ADR 0128](decisions/0128-agent-files-only-from-the-default-home.md)).
- The console says live updates start once a project exists, instead of reconnecting forever.
- The seven `wildcode-*` bench tasks are retired: their starting commit is gone from GitHub ([ADR 0129](decisions/0129-retire-bench-tasks-whose-start-is-gone.md)).


## Facts for the Check phase; the supervisor decides what the rules cannot (GH #81)

MISSION.md and [ADR 0130](decisions/0130-models-decide-code-keeps-boundaries.md) set the bar: the factory must beat
one agent working alone, and models decide the next step from facts while code keeps the boundaries. On wildcode
#78 and #81 the work itself was 22–29% of the item's cost, the #81 checker passed the item after running only
`git log` and `grep`, and a fresh merge checkout could not run `npm test` (`vitest: not found`).
[ADR 0131](decisions/0131-facts-for-the-check-phase-and-the-supervisor-decides-it.md):

- Acceptance judgments see what the agent was observed to run (from its transcript), apart from its report;
  `check.acceptance` v4 asks for evidence that behaviour was exercised.
- What rules C3, C4 and a doubted C1 decided is now the supervisor's decision from the facts (C5, `item_decision`):
  pass, recheck, prepare the checkout, reopen, replan or escalate, inside code-kept boundaries.
- The environment a task prepared moves to the merge checkout and is copied into later checkouts.
- The judgment fallback runs without tools; each item records its stage value (`item.value`) and the planner sees it.
- Batched fallback judgments write the evidence a task's criteria share once; a task that changes a shared interface
  owns the files that must change with it. On wildcode #84 (two tasks) the changes held: the environment carried
  over, the checker verified in a browser, C5 passed the item on observed evidence, and PR #89 was correct.
