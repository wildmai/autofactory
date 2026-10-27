# 0027 — A resumed Codex run repeats the role prompt, rules and a skill index

Status: accepted. Extends section 8.2 (Codex prompt assembly).

## Problem

Rework resumes the task's agent session with the next cycle's briefing (section 6.2). Claude Code gets the role
prompt again on every turn, as `--append-system-prompt`, and its skills stay in `.claude/skills/`. Codex has no
system prompt flag, so the factory puts the role prompt, the role rules (0025) and the inlined skills (0026) at the
top of the first prompt only. A resumed Codex run got the bare briefing. The role existed only in the first turn
of a session, which Codex may compact away once the session grows long.

This is not about role edits. A task pins its role version when it is created, and rework keeps it (section 9), so
the role is the same in every cycle. The gap is only that a long Codex session can lose it.

## Decision

`materializeCodex` puts `codexResumeHeader(role)` before the briefing of a resumed run. It contains:

- the role prompt, the same text as in the first cycle;
- the `## Role rules` section (0025);
- a `## Skills` index: one line per skill with its name, the `description` from its `SKILL.md` front matter, and
  the path `.codex/skills/factory-<name>/SKILL.md`. The skill text is not inlined again: the session saw it in its
  first prompt, and the files are written to the worktree again on every run (0026).

A fresh session (the first cycle, or a retry, which clears the session) gets the full `codexPromptHeader` as
before. The in-run repair turn is unchanged: it follows straight on the same turn's prompt.

## Not changed

Claude Code runs are unchanged. The skill index costs a few lines per resume; the skill text is not repeated.
