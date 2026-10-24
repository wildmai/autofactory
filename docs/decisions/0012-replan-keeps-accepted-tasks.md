# 0012 — A replan keeps accepted tasks

Status: accepted (first live GitHub run, 189-sketch/wildcode)

## Problem

Section 6 says a replan marks the old plan's unfinished tasks `superseded` and that a task is ready only when its
dependencies are accepted in the same active plan. It does not say what happens to tasks that were already
accepted. A new plan whose later tasks depend on finished work has to list that work again, and `plan.apply`
created every listed task fresh. In the live run the supervisor kept `T1-frontend-page` with the goal "Already
accepted ... do not re-run", and the factory ran it again. It changed nothing, its acceptance scores were
middling, and Act escalated the item.

## Decision

When a plan is applied, a task it lists with the same key and role as an accepted task of the same work item
moves into the new plan as it is (its `plan_id` changes; state, cycle, runs, checks, branch and sub-issue stay).
It is not run again, and dependencies on it are met at once. `plan.applied` lists the carried keys.

The supervisor's replan briefing says so: list an accepted task again with the same key and role to keep it, and
give work that must be redone a new key.

Moving the row is not a state change, so it does not go through `engine.transition()`.
