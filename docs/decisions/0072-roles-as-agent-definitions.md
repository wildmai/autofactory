# 0072 - Roles as Claude Code agent definitions

The main-session system-prompt replacement described here is superseded by [0111](0111-preserve-native-claude-context.md).

Status: accepted. Changes section 8.1 (how a Claude Code run gets its role) and section 8.3 (what a briefing holds).

## Problem

A Claude Code run got the role prompt appended to the CLI's default system prompt, and every briefing repeated the
factory's general rules (untrusted fences, findings, evidence, when to stop, the output). Roles existed only in the
factory's database: nothing in the operator's Claude config described them, their tools, MCP servers or skills.
The operator's global `~/.claude/CLAUDE.md` is loaded into every run too, so anything project-specific there
reaches every project's agents.

## Decision

- **Factory norms.** One text, `FACTORY_NORMS` (packages/harness/src/agents.ts), says how every factory agent works:
  briefing first, a resumed session gets only what changed, untrusted fences, stay in your paths and report findings,
  evidence per criterion, follow the repository's conventions, stop when done, finish with the schema. It is part of
  every role's system prompt (Claude Code and Codex), and briefings no longer repeat it.
- **Agent files.** Each published Claude Code role is written to `~/.claude/agents/factory-<role>.md`
  (`$CLAUDE_CONFIG_DIR/agents` when set): its tools and denies, model and effort from the default tiers (0071),
  permission mode, MCP servers and skills by name (never their secrets), and the norms with the role's prompt as its
  body. `factory start` and `pnpm dev` write them on start, on publish and when a tool is allowed from the console.
  Files of roles that are gone are removed. A file without the factory's first-line mark is never touched.
  `FACTORY_CLAUDE_AGENT_FILES=0` turns this off.
- **Runs.** On Claude Code 2.1.281 and later (read once per adapter from `--version`), a run writes its own resolved
  definition (its project's model, effort, the scratch note) to `agents.json` in the run folder and starts with
  `--agents <file> --agent factory-<role>`. A session definition takes precedence over the file of the same name, so
  project settings apply. The agent's prompt replaces the CLI's default system prompt, as for a subagent. Permission
  rules (`--allowedTools`, `--disallowedTools`, `--permission-mode`) and `--mcp-config` stay as they were. Older CLIs
  get the same text through `--append-system-prompt`.
- **Global CLAUDE.md.** `factory doctor` and `factory start` warn when `~/.claude/CLAUDE.md` is over 6,000
  characters: it should hold general collaboration norms only, a project's rules belong in that project's CLAUDE.md,
  and a role's in its agent.

## Consequences

- The agents appear in the operator's own Claude Code sessions as subagents; their descriptions say they are the
  factory's.
- Not verified against a live CLI on the build host (no paid runs); `pnpm test:live` covers it. If a CLI version
  mishandles `--agent` in print mode, `FACTORY_CLAUDE_AGENTS_MODE=append` (factory.env) runs every role the old way.
  `--effort` still needs the newer CLI either way.
- Tests: harness agents.test.ts (definitions, files, sync, argv in both modes, a run through the fake harness),
  materialize (Codex header), apps/cli start test (agent files in the given Claude config).
