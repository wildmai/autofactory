# 0128 - Agent files only from the default home

Status: accepted. Amends 0072 (agent files in the operator's Claude config).

## Problem

0072 writes each published role to `~/.claude/agents/factory-<role>.md` on every start. A factory started with another
home (`FACTORY_HOME` or `--home`: a test instance, a second factory, a trial run) wrote them too, overwriting the
files of the instance the operator uses, with that home's role versions. On the wildcode trial (2026-12-15) a start
from a scratch home put ten files into a `~/.claude/agents` that did not exist before.

## Decision

- `FACTORY_CLAUDE_AGENT_FILES=0` turns the files off and `=1` on, from any home.
- Unset, only the default home (`~/.factory`) writes them; any other home does not.
- `factory start` and `pnpm dev` follow the same rule. The runs themselves are unaffected: each passes its own role
  definition with `--agents` (0072).

## Consequences

Tests: apps/cli/test/cli.test.ts (`agentFilesOn`), apps/cli/test/start.test.ts (a test home writes them only when
told to).
