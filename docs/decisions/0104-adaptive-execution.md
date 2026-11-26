# 0104 - Adaptive execution and user-selected skills

GH #35 repeatedly investigated the same dependencies while every assignment paid for mandatory TODO planning and review.
A regression also showed that removing an uncompleted TODO could reset the no-progress detector without producing new evidence.
The harness must keep execution aligned with the goal while letting the agent choose the appropriate working method.

## Behavior

When an assignment starts, the agent may use its tools and return either its deliverable or an ordered execution plan.
A direct deliverable goes through the existing task checks and acceptance rules without internal TODO planning or review calls.
A chosen plan retains structural validation, semantic review, persistent checkpoints and verification before advancing.
Instructions and user-configured skills guide the choice; size labels do not force an internal execution strategy.
Unchanged assignments resume their own execution session for the same output contract and step, including after supervised rework, with the cumulative session cost supplied as the billing baseline.
An uncharged lookup failure for an unavailable session can fall back once to fresh execution with the persisted briefing and evidence.
Planning corrections and independent reviews keep separate sessions.
Tool approvals resume the explicitly authorized session with its held call.

Old mandatory internal plans remain historical records; the next ordinary attempt can choose its strategy again.
Deferred approvals retain their existing plan continuation.
TODO count and step names never demonstrate progress toward the original assignment.
Stall detection uses original acceptance IDs and unique independently verified Git trees across cycles, including cycles without a new local plan.
Task memory preserves historical verification sources and candidate commits separately from current completion.

## User configuration

Default role skill bindings are empty.
The registry resolves the names supplied in user role configuration against the configured library and project overrides.
Existing published user role versions and their explicit bindings remain authoritative.
The example skill library is optional content and is never attached automatically.
Default prompts use concise EARS requirements, outcome-based specs and executable test cases without prescribing application filenames, layouts or business fields.
Users can replace those prompts and select their own skills.

## Verification

Small-issue scenarios exercise direct implementation through both supported harnesses and assert one worker invocation with no internal TODO events.
Planned execution scenarios retain ordered checkpoints, failure correction, independent review and deferred authorization coverage.
Session assertions distinguish execution continuation from independent review and verify the cumulative cost baseline.
The reproduced no-progress counterexample must remain stalled after a plan merely removes a TODO.
