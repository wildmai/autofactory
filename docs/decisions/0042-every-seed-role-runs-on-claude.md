# 0042 — Every seed role runs on Claude Code, and a task runs on its role's harness

Status: accepted. Changes the seed roles of section 9 (`frontend` and `reviewer` named `codex`) and replaces the
reviewer rule of 0007 ("a reviewer runs on the other harness from most of the work it reviews"). Asked for by the
operator: all agents run on Claude, so benchmarks and regression runs compare one model family.

## Problem

1. **Two seed roles named Codex.** `frontend` and `reviewer` defaulted to `codex`. On a host without Codex they
   already fell back to Claude Code, but on a host with Codex the same plan ran on two model families, so a
   benchmark result depended on what was installed.
2. **The reviewer's harness ignored its role.** 0007 ran a reviewer on the harness most of its dependencies did
   not use. With every role on Claude Code, that rule put the reviewer on Codex wherever Codex is installed, against
   the role's own setting.

## Decision

1. The seed `frontend` and `reviewer` roles name `harness: claude_code`. Their `permissions.codex` stays, so an
   operator who switches a role back to Codex gets the same sandbox as before. The 0035 boot update brings the change
   to installations where nobody edited those roles.
2. A task the plan leaves at `harness: null` runs on its role's harness, the reviewer included. If that harness is
   not available, the other one is used, as before. A plan may still name a harness for one task, and a team that
   wants a second model family to review sets the reviewer role's harness to `codex`.

## Consequences

- `pickHarness(spec, available)` takes only the role's harness and the availability check.
- The M4 acceptance scenario still runs frontend and backend on different harnesses: its plan names Codex for the
  frontend task instead of relying on the seed default.
