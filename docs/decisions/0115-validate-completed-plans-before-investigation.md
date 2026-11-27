# 0115 - Validate completed plans before opening investigations

GH #54 returned three task plans with investigation text saying the investigation was unnecessary.
The planner treated each explanation as a new request and discarded the candidate plan.
A separate candidate used an empty no_change value and was rejected before work could start.
The longest supervisor invocation took 31 minutes while the issue still had no tasks.

A plan containing tasks or a no-change conclusion now goes to normal validation with investigate cleared.
Blank no_change values become null.
Conflicting nonblank no-change conclusions and task lists still fail validation.
A pre-plan investigation requires an output with neither tasks nor a no-change conclusion.
One focused probe can run before the first plan is validated.
Further discovery can be assigned to an execution task with scoped tools and observable acceptance criteria.
Planning uses medium effort and an eight-minute invocation limit and the pre-plan probe has a five-minute limit.
These limits bound individual calls and leave task execution and the existing recovery path available.

The role editor explains the difference between Claude Code Plan mode and a writable Supervisor worktree.
See [ADR 0116](0116-preserve-native-supervisor-plan-files.md) for effective tool permissions.
