# 0111 - Preserve native Claude Code context

Date: 2026-11-27.

## Evidence

The live wildcode Analyst used repeated Bash and inline Python commands to inspect the reference website.
Its Factory invocation selected a custom main agent whose nonempty prompt replaced Claude Code's default system prompt.
This removed the native system instructions from the main session instead of layering role requirements onto them.
The observed tool choices alone do not prove that prompt replacement was their only cause.

A separate Windows reproduction found that `capture('claude', ['--version'])` reported npm Claude Code 2.1.325 while raw `spawn('claude', ['--version'])` launched the standalone 2.1.201 installation.
The npm wrapper took priority for the version probe but was skipped by raw process creation.
Claims of parity with manually launched Claude Code therefore require fixing both prompt composition and executable selection.

## Decision

This replaces the main-session prompt replacement in [0072](0072-roles-as-agent-definitions.md).
Claude Code itself supplies the installed version's native system prompt, including its tool guidance, environment context and coding conventions.
Factory does not copy a static or reconstructed default prompt into its own source or configuration.
Such a copy would become stale across CLI versions and could omit dynamic context.

Modern Factory invocations still select their named main agent with `--agents` and `--agent` for model and effort configuration.
Its run-scoped definition has an empty `prompt` and no `memory` override, preserving the native main-session system prompt.
The existing `role-prompt.md` file contains the common Factory norms, followed by the role instructions and scratch-directory instructions.
`--append-system-prompt-file` appends that supplemental context after the native system prompt.
The optional global Markdown definitions remain ordinary Claude Code subagent exports; run-scoped definitions take precedence for Factory main sessions.

Modern resumed invocations pass `--system-prompt-snapshot off` so an earlier replacement prompt cannot remain cached and updated role instructions take effect before work continues.
Older CLIs retain the existing text-append compatibility path.
Permissions, approval hooks, brokered access, role model selection, skills and structured reporting retain their existing boundaries.
Retaining native context does not grant a role permissions that Factory denied.

On Windows, both version detection and execution use the same command resolver.
For a PATH-selected npm Claude wrapper, resolve the executable from the adjacent official package's `bin` entry instead of silently launching a lower-priority standalone installation.
Other explicitly selected binaries and fake `.mjs` harnesses retain their existing behavior.

The supported composition and resume semantics are documented in the [CLI reference](https://code.claude.com/docs/en/cli-reference.md#system-prompt-flags) and [empty agent prompt reference](https://code.claude.com/docs/en/sub-agents.md#choose-the-subagent-scope).

## Verification boundary

Verification uses the real wildcode checkout, published role configuration, operator login and Claude Code CLI.
Compare a native CLI invocation with the Factory adapter for file reading, creation, revision, available tools and resolved model.
Resume the Factory session with a marker present only in updated supplemental role context and verify that it takes effect.
Then install the packaged change and inspect the actual resumed work-item invocation.
No unit suite is executed, following the user's instruction.
Preserving the native prompt and observable capabilities does not guarantee identical stochastic answers or identical interactive and noninteractive behavior.

The [live receipt](../verification/native-claude-context-2026-11-27.json) confirms that the actual recorded Factory request retains the native core instruction block as an exact prefix, followed by the supplemental context.
All 25 built-in tools match the native invocation; the excluded tools are unassigned operator MCP services and their resource helpers.
Both paths exercised Read, Write and Edit, and the Factory path also exercised Skill.
The focused resumed role-context check returned the marker supplied only in the updated supplemental system context.
The receipt also retains the observed formatting and instruction-following differences from the first broad comparison.
