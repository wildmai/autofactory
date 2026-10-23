# 0004 — Gaps filled in the workflow engine and settings

Date: 2026-10-23. Each item is a case the spec leaves open; the default chosen here is what the code does.

1. **`accepting` can fail.** Section 11.3 runs full checks on the integration branch before marking the PR
   ready, but the 6.1 table has no exit from `accepting` for a failure. Added `accepting + integration.failed →
   escalated` (attention item, comment); the draft PR stays open. `/factory approve` from `escalated` still
   goes to `accepting`.
2. **"previous" state after escalation.** `escalated + command.retry → previous` needs the state before the
   escalation. There is no column for it, so `paused_from` doubles as "state to return to" for both pause and
   escalation. It is cleared when the item leaves `paused` or `escalated`.
3. **Task escalation escalates the work item.** 6.2 sends a task to `escalated`; the work item moves to
   `escalated` too (`task.escalated`), so it shows up in the attention queue. `/factory retry` resumes both.
4. **`/factory replan` while `in_progress`** (section 7.5) kills running runs and moves to `replanning`.
5. **Triage guard order.** Out of scope or a confident duplicate is checked before readiness, so a clear
   out-of-scope issue is rejected instead of asking questions.
6. **Work item budget in minutes.** 11.1 rejects plans whose estimates exceed 80% of "the work item budget in
   minutes", which section 16 does not define. Added `budgets.per_work_item_minutes` (default 480).
7. **Attention items** have no table. They are `attention.changed` events plus work items in a waiting state
   (`needs_info`, `awaiting_human`, `awaiting_approval`, `escalated`) and dead outbox rows; `GET /api/attention`
   combines them.
8. **Reconcile cursors** are stored as `reconcile.cursor` events (no column in section 5).
9. **M1 walking-skeleton strategies.** Until Jev and supervisor runs are wired (M2), triage is fixed
   (route auto, kind from labels, readiness 5), the plan is one `backend` task, and acceptance is read from the
   report's own claims. The fixed planner does not follow playbooks.
10. **Graceful shutdown** aborts the runs it owns (status `cancelled`); a crash leaves them `running` and the next
    boot marks them `failed` with `orchestrator_restart`. R2 retries either way.
