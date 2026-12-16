# 0125 - Answer a task's fallback judgments in one supervisor call

Status: accepted. Amends section 10.4 (the supervisor fallback).

## Problem

Without a Jev key every judgment falls back to a read-only supervisor run (10.4), and `check.acceptance` asks one
question per criterion plus `report_consistent`. On wildcode GH #78 (2026-12-15) that was 11 fallback runs for one XS
bug, each a full Claude Code invocation with 22–77k input tokens of fixed context: $0.90 of the item's $1.94 (46%).
The questions are independent and each is small; the cost is the per-call context.

## Decision

- `JudgmentService.askAll(inputs)` answers several judgments. Each is answered from the cache or by Jev on its own,
  exactly as `ask` does. Those left for the fallback go to one supervisor call: one schema property per judgment
  (`judgment_1`, `judgment_2`, ...), each holding that judgment's usual fallback object, and a prompt that lists each
  judgment's own state and questions and asks for each to be judged only from its own state.
- One judgment left over is asked exactly as before (same prompt, same schema), so single judgments do not change.
- Every judgment still gets its own `judgments` row, answers, route and `judgment.created` event; they share the
  call's latency. A judgment the batched answer leaves out gets no answer and so routes low, never as met.
- A task's `check.acceptance` (each criterion and `report_consistent`), and the checker's, are asked with `askAll`.
  Nothing else changes: Jev over HTTP is still asked one judgment per request.

## Consequences

One fallback call per task's acceptance instead of one per criterion. Tests: packages/jev/test/jev.test.ts (one call
for several judgments, each answer to its own judgment; a single leftover asked as before, Jev's answers kept; a
missing answer routes low).
