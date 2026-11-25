# 0094 - Caller-defined output exit gates

The live GH #35 plan reviewer returned `request_changes` with summary `placeholder2` and no findings.
The JSON satisfied the Review schema but provided no actionable reason to change the plan.
Factory passed it to the planner, spending another planning turn on invalid review feedback.

Harness requests may define an output validator in addition to their JSON schema.
The harness evaluates it only after schema validation succeeds.
An exit-gate failure returns concrete violations to the same agent session for one tool-free correction within the original deadline and cost cap.
The agent may reassess its verdict against the existing evidence but may not invent evidence or weaken criteria.
A second failure returns invalid output and cannot authorize downstream work or rework.

Independent TODO reviews require a substantive summary and actionable findings for `request_changes`.
Each rejection finding must identify a problem and explain a concrete correction.
An approving verdict cannot contain a major or blocker finding.
These are requirements on the review deliverable itself, independent of whether the proposed plan or implementation is acceptable.
Only a review that passes its own exit gate reaches the task's plan or evidence decision.
