# 0003 — Task branch names and seed MCP servers

Date: 2026-10-23.

## Task branches

Section 11.3 names the integration branch `factory/<key>` and task branches `factory/<key>/<task>`.
Git stores refs as paths, so `refs/heads/factory/gh-4` (a file) and `refs/heads/factory/gh-4/be`
(which needs a directory of the same name) cannot both exist: `git worktree add` fails with
"cannot lock ref". Found by `packages/workspace/test/workspace.test.ts`.

**Decision:** task branches are `factory/tasks/<key>/<task>`; the integration branch stays `factory/<key>`.
Keys are slugged (`GH #142` → `gh-142`), so no work item can be named `tasks`.

## Seed MCP servers

The console design lists MCP servers per role (postgres-readonly, docs-search, …). Their commands need
per-installation credentials and binaries, and a missing server makes runs noisy or failing. The seed
roles therefore ship with `mcp_servers: []` and a comment naming the design's suggestions;
`config/mcp/*.json` holds ready-to-edit definitions. An operator enables them per role in the console.
