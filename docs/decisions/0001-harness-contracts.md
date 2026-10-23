# 0001 — Harness contracts (M0 findings)

Date: 2026-10-23. Contract tests: `packages/*/test/*.live.test.ts`, run with `FACTORY_LIVE_TESTS=1 pnpm test:live`.

## Claude Code 2.1.309 — verified live

| Item | Finding | Adapter behaviour |
| --- | --- | --- |
| `--json-schema` with `--output-format stream-json` | Works. | Used as in section 8.1. |
| Structured output field | `result.structured_output` on the final `{"type":"result"}` event; `result.result` holds the same JSON as text. | Read `structured_output`; fall back to JSON in `result` text. |
| `$schema` keyword | **Rejected**: `--json-schema is not a valid JSON Schema: no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`. | **Deviation:** `harnessSchema()` strips the top-level `$schema` before passing a schema to either CLI. Ajv in code still validates with the full schema. |
| `$ref` / `$defs` | Accepted (triage schema round-trips). | No dereference step needed for Claude Code; `dereference()` exists for Codex if needed. |
| Session id | Present on every event, first in `system/init`. | Taken from the first event that carries it. |
| `--resume <id>` | Keeps the same `session_id`. | Rework and repair turns resume. |
| Cost / usage | `result.total_cost_usd`, `result.usage.{input_tokens,cache_creation_input_tokens,cache_read_input_tokens,output_tokens}`. | `costSource: reported`; input tokens include cache tokens. |
| `--max-turns` | Not listed in `--help` but accepted. | Passed as in the spec. |
| `--max-budget-usd` | Exists (not in the spec). | **Addition:** passed from role `budget.max_cost_usd` as a second guard. |
| Structured output mechanism | The model calls a `StructuredOutput` tool; appears as a `tool_use` event. | Shown as a tool event in the live log. |

## Codex CLI — not installed on the build host

`codex` is not on PATH, so the stdin prompt (`-`), `-o`, `--output-schema`, the order of flags around `resume`
and the JSONL event names (`thread.started`, `item.completed`, `turn.completed`, `turn.failed`) are implemented
from the Codex docs and covered only by the fake harness. `codex.live.test.ts` is skipped with that reason in
its name. Re-run the live suite once Codex is installed and pin `harnesses.codex.pinned_version`.

## gh, Linear, Jev — no credentials on the build host

- `gh` 2.103.0 is installed but not authenticated; `github.live.test.ts` (token, push access, sub-issue
  create/link/delete) needs `GH_TOKEN` and `FACTORY_SANDBOX_REPO`.
- Linear introspection (`linear.live.test.ts`) needs `LINEAR_API_KEY`; it writes
  `packages/trackers/src/linear/introspection.json`, which then must be committed.
- Jev (`jev.live.test.ts`: `GET /v1/models`, one `noul` question) needs `JEV_API_KEY`.

All three are skipped with the reason in the test name until the secrets exist.
