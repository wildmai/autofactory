# 0118 - Short plans and Factory check evidence

The GH #63 plan ran specification, implementation, testing and review in sequence for a low-risk change in one area.
Workers repeated project checks that Factory already runs after execution.
The Claude Code scheduler also accepted settings above the harness queue's eight-job concurrency.

Recommended playbooks favor a single implementation task with focused tests for a low-risk change in one area when the project has an independent checker and the task can build on existing interfaces.
The planner can still assign separate work for a concrete risk, a contract dependency or an explicit user requirement.
Required playbooks retain their existing rules.

For a direct execution, a unique `command` criterion whose text is exactly a configured required command in backticks may receive evidence from Factory after execution.
The direct-execution event records the assigned check and command.
Checks attach the real result to the report before acceptance and block acceptance when the assigned check is unavailable or fails.
Checks also record their attempt and candidate commit for subsequent handoffs.
Behavioral criteria and the independent verification of integrated work keep their existing evidence requirements.

Eligible local Claude Code writing sessions can delegate a focused repository lookup to a read-only helper with a six-turn bound.
The main session owns the deliverable, and existing role denials and approval requirements control whether the helper is offered.
The Claude Code slot setting defaults to ten and values above ten are capped, including previously stored settings.
An explicit lower value and the per-issue concurrency policy still apply.
