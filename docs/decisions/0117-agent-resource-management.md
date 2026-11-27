# 0117 - Manage agent skills and MCP servers

The Agents screen manages the Factory skill and MCP libraries separately from the resource selections saved in each role version.

The Skills card discovers `SKILL.md` folders from the role harness's configured home, which defaults to `~/.claude/skills` for Claude Code and `~/.codex/skills` for Codex.
Factory library skills with the same name take precedence, and a project's `.factory/skills` retains priority when a role runs in that project.
A task-level harness override keeps the skill selections from the pinned role version.

The skill manager can create a `SKILL.md`, import a skill folder with its companion files, or copy a discovered skill into `config/skills`.
The MCP manager creates stdio servers and imports named servers from JSON into `config/mcp`.
Both libraries are read as roles are resolved, so a process restart is unnecessary.

Library deletion requires users to remove references from current role versions and drafts first.
If an earlier version still references a resource, the registry retains it under `.retired` and reserves its name so the earlier version can continue to resolve it.

`GET /api/skills?harness=claude_code|codex` lists the applicable skill catalog.
`POST /api/skills` and `DELETE /api/skills/:name` change the Factory library.
`POST /api/mcp-servers` and `DELETE /api/mcp-servers/:name` change the MCP library.
