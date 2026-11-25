# 0095 - Effective role prompts and step-level completion

The November 25 audit compares source templates, published role versions, common harness rules and the actual run prompt.
These are different inputs and must be reviewed together.
Published custom prompts are not silently replaced by a package installation.
Existing task prompts and skills remain pinned to their planned version, while current tool rules and budgets continue to apply to new attempts.

Role prompts define the role's inputs, allowed work, deliverable and evidence requirements.
Supervisor prompts do not ask for commands that the control scope prohibits.
Architect prompts trace required specification behavior to contract rules and examples before implementation.
Implementer and tester prompts require current-step evidence rather than completion of later tasks.
Reviewer prompts require actionable rejection findings and consistent verdicts.
Checker prompts reuse checks already proven on the same candidate and verify merged user behavior.
Liaison and deployer prompts keep their existing explicit action and preview-only boundaries.

The current TODO, rather than the parent task, is the unit of a worker report.
A step with all its criteria established reports done with no wait, even when later steps remain.
A genuine wait identifies an external prerequisite for an unmet current criterion.
The harness returns contradictory status and wait fields to the same agent's exit-gate correction.

Project test checks remain required on test-proving steps, the final TODO and final task acceptance.
An earlier command-only step records global test outcomes as informational because tests may be a later planned deliverable.
Zero-test execution remains failed evidence and cannot satisfy a test-proving step or final task acceptance.
Build, type and path checks retain their existing requirements.
This permits a read-only contract probe to finish without inventing tests outside that step's scope.

Assigning an MCP server to a role enables that server's tools without requiring a second manual allow-list entry.
Explicit deny rules and tool-free control invocations still apply.
Architect defaults permit edits needed by the assigned task; the task's allowed paths retain the work boundary.
Optional MCP services requiring credentials or external installation are not started merely because an example configuration exists.
