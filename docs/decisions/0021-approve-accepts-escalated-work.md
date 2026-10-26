# 0021 — `/factory approve` on an escalated item accepts the escalated task and continues the plan

Status: accepted (live run on 189-sketch/wildcode GH #60)

## Problem

Section 6.1 sends `escalated + command.approve` straight to `accepting`, which integrates whatever is on the
integration branch. On GH #60 the supervisor escalated `T5-frontend-light-tokens-v2` (the CSS was done, but the
agent could not attach `node -e` output) and offered "(b) accept T5 as it stands and move the evidence to the
tester task". The escalation comment listed `/factory approve` as a reply, so a person used it. The item went to
`accepting`: T5's commits were never merged (only accepted tasks merge, section 11.3), T6 and T7 never ran, and the
PR held only T4's test-helper change. The approval comment still said "Every task passed its checks and acceptance
review", so the PR was merged and the issue closed as completed without the feature.

## Decision

`escalated + command.approve` (write access) depends on the current plan's tasks:

| Current plan | Result |
| --- | --- |
| One or more escalated tasks, and each has a succeeded latest run with every required check ok | back to the previous state (`paused_from`, default `in_progress`); each escalated task goes `escalated → deciding`, and its Act job accepts it as a human decision (`rule_id = human_approve`, `decided_by = human`). Accepting merges the task branch as usual (a merge conflict reworks or escalates as in 11.3), unblocks dependents, and the plan runs to the end. |
| An escalated task whose latest run failed or has a failed required check | refused; the command reply names the task and says to use `/factory retry` or `/factory replan <note>`. A person cannot accept work that failed a check (the same limit R8 puts on the supervisor). |
| No escalated task, but tasks that are not accepted (for example R1 stopped the item before they ran) | refused; nothing would merge them. |
| Every task accepted (for example `integration.failed`) | `accepting`, as before. |

The Act job knows the approval from the ledger (the task's latest `task.state` event is `escalated → deciding` by
`command.approve`), so an orchestrator restart that re-queues the job keeps it a human decision.

The approval comment is built from the current plan's decisions: it says how many tasks passed review, and names
any task a person accepted with `/factory approve`. The escalation comment says what each reply does.

## Not changed

`awaiting_approval + command.approve` still means done (the PR is a person's to merge, section 11.3).
