# 0129 - Retire bench tasks whose starting commit is gone

Status: accepted. Amends 0043 (the benchmark) and 0053 (tasks on a git repository).

## Problem

The seven `wildcode-*` tasks start from commit `5c9e8a63` of github.com/189-sketch/wildcode. That repository's history
was replaced (it is now a Markdown reader) and the commit is gone: fetching it fails with `not our ref`, and no clone
on the bench host kept it. `pnpm bench --tasks 'wildcode-*'` failed with that git error and nothing else, and the
tasks still counted among the benchmark's tasks.

## Decision

- A task may say `retired: <why>`. A retired task is not listed (`listTaskIds`, the default selection and
  prefix patterns skip it), and asking for it by name, or loading it, fails with its reason. Its folder stays as the
  record of what it measured.
- The seven `wildcode-*` tasks are retired with that reason. The repository's current code would need new tasks, not
  these: their issues are about a website that the repository no longer contains.
- When a fetch fails because the commit is not on the remote, the error says so and names the two fixes: pin the
  task to a commit that exists, or retire it.

## Consequences

Tests: tools/bench/test/tasks.test.ts (a retired task is skipped and explained; the wildcode tasks are retired; a
commit missing from a remote gives the explanation).
