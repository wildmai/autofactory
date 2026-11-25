# 0092 - Agent entry gates and internal correction

Every role receives a shared entry and exit protocol through the harness agent definition.
Entry requires a concrete objective, authoritative inputs, predecessor evidence, permitted scope and tools, acceptance criteria, and a remaining budget.
Exit requires an appropriate structured deliverable, preserved requirements, and observable verification evidence.
Missing prerequisites and external blockers are reported rather than invented or bypassed.

Task execution enforces these rules before releasing dependent work.
The existing scheduler admits tasks after their dependencies are accepted.
The TODO planner validates coverage, ordering, scope and estimates before an independent semantic review.
A rejected plan is returned to its planning agent with the proposed plan, concrete errors and full review findings.
Any investigation required by a worker belongs in a bounded TODO with a blocking question and an exit condition.

Each TODO executes only after earlier steps are verified.
Factory checks the actual candidate and a separate reviewer verifies the step evidence.
Missing claims, failing checks and rejected evidence return to the same task's internal correction loop.
Only a verified step can advance the plan.
Corrections retain committed work, the original step base and prior verified evidence.

Planning and step execution each permit two correction turns within the existing task time and cost caps.
Repeated unchanged evidence and the same failed gate stop correction early.
Cancellation, a deferred approval, permission refusals, missing commands, path violations and external findings retain the existing supervisor or approval routing.
No correction may grant itself permissions, widen paths or weaken acceptance criteria.
Every rejection records its attempt, feedback and whether another correction is permitted.

Control roles retain their existing schema repair and planning validation loops.
Supervisors own task replanning and external blockers after internal correction cannot converge.
Acceptance and integration retain their existing independent gates.
