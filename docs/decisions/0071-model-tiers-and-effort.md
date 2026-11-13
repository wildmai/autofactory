# 0071 — Model tiers and effort per role

Status: accepted. Adds to section 9 (role.yaml) and section 16 (`harnesses`).

## Problem

Every role had `model: null`, so every run (a supervisor plan, a one-line triage, a Jev fallback, a frontend task)
used the same model, the CLI's default, at the same effort. Planning and coding need a strong model; deciding on a
compiled briefing, triage and learning do not. Measured on the local database: supervisor runs were 14 of 29 runs and
28% of the spend.

## Decision

- A role names a **tier** (`deep`, `standard`, `light`; default `standard`) and an **effort** (`low`, `medium`,
  `high`, `xhigh`, `max`, or null for the CLI's default). `model:` on a role still pins one model and wins.
- `harnesses.<h>.tiers` maps each tier to a model. Claude Code defaults to `opus`, `sonnet`, `haiku` (CLI aliases,
  which follow the newest model of each family); Codex to null (the operator's own Codex model).
- `harnesses.<h>.model`, when set, still applies to every role without a model of its own, whatever its tier (the
  benchmark pins one model this way). Resolution: role model → harness model → tier model → CLI default.
- Seeded roles: supervisor and architect `deep`/`high`; backend, frontend and reviewer `standard`/`high`; tester,
  checker and analyst `standard`/`medium`; deployer and liaison `light`/`low`.
- **Run profiles.** Role runs outside a task use a profile on top of the role: plan and replan keep the role's tier
  and effort; decide and recover use `medium` effort; triage and a judgment answered for Jev use `standard`/`low`;
  learn uses `light`/`low`; the analyst's clarify run uses `low` effort. A role's own `model:` is never overridden.
- Effort reaches Claude Code as `--effort` (2.1.281 and later, the same gate as 0072; older CLIs run at their
  default) and Codex as `model_reasoning_effort` in the run's config.toml (`max` becomes `xhigh`, Codex's highest).

## Consequences

- Upgrading changes the model of every seeded role that nobody edited (seedRoles publishes the new version):
  routine runs move from the operator's default model to the tier's. A project that wants the old behaviour sets
  `harnesses.claude_code.model`.
- Tests: registry (tiers, harness model, role model, profiles, every seeded role has a tier and an effort),
  harness (`--effort` only on a CLI that has it, Codex config).
