# 0127 - The doctor checks that gh can reach GitHub

Status: accepted. Amends 0016 (environment checks).

## Problem

`factory doctor`, `factory start` and the console's setup wizard passed "GitHub CLI" whenever `gh --version` ran. On
the wildcode host (2026-12-15) gh was installed and logged out, and no project had a token: every check was green
and the first GitHub call failed.

## Decision

- When gh is installed, the doctor also runs `gh auth status`.
- Signed in: ok. Not signed in but a GitHub project brings its own token (`FACTORY_GITHUB_TOKEN`; the CLI looks in
  the settings and the project folders, the console counts GitHub bindings): ok, and the detail says the projects
  use their own token. Neither: a warning whose fix is `gh auth login` or a project token.
- gh missing is unchanged (a failure when GitHub is used, else a warning).

## Consequences

Tests: apps/orchestrator/test/logger.test.ts (`runDoctor`: the three login cases).
