# 0026 — Codex gets each skill's whole folder, not just the start of its SKILL.md

Status: accepted. Extends section 8.2 (Codex prompt assembly) and section 9 (skills).

## Problem

A skill is a folder: `SKILL.md` plus any reference files, scripts or examples. Claude Code gets the whole folder
in `<worktree>/.claude/skills/factory-<name>/`. Codex has no skill folder of its own in the factory, so section 8.2
inlines skills into the prompt header, capped at 20,000 characters in total. Three things were lost:

- Only `SKILL.md` was inlined. A skill's other files never reached Codex.
- A `SKILL.md` that crossed the cap was cut without a word.
- Once the cap was used up, the remaining skills were skipped entirely, and the agent never learned they existed.

## Decision

- `materializeCodex` writes every skill's whole folder to `<worktree>/.codex/skills/factory-<name>/`, the same
  way `materializeClaude` writes `.claude/skills/`. It adds `.codex/skills/factory-*/` to the repository's
  `info/exclude`, so the files never show up in diffs, commits or the `forbidden_paths` check. It rewrites the
  folders on a resumed run too: a rework cycle's session was pointed at them in its first prompt.
- The prompt header still inlines `SKILL.md` text up to the same 20,000-character cap, and now names the folder:
  - a `SKILL.md` that was cut ends with `[Cut at the prompt's skill limit. The rest is in <dir>/SKILL.md.]`;
  - a skill past the cap gets its heading and `Not inlined: … Read <dir>/SKILL.md before you start.`;
  - a skill with other files lists them: `This skill's other files are in <dir>/: ref/api.md, …`.
- The paths are relative to the worktree, which is Codex's working directory (`-C`) both locally and in a
  container. Both Codex sandboxes (`workspace-write` and `read-only`) let the agent read them.

## Not changed

The cap and the order of skills are unchanged. Codex may also discover `.codex/skills` on its own in newer
versions; the factory does not rely on that, because `codex` is not installed on the build host (0001) and it
cannot be contract-tested.
