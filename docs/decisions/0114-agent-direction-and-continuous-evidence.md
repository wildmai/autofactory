# 0114 - Agent direction with continuous facts and independent verification

## Problem and scope

Wildcode issue #43 repeatedly reworked its contract while implementation remained pending.
The runtime discarded minor review observations, shortened correction text, selected feedback by the preceding cycle rather than the latest attempt, and interpreted mechanical finding fingerprints as semantic progress or standstill.
Default role and document ordering also constrained the coordinator's available strategies.
These observations require a change in responsibilities, beyond additional defect-specific branches.

This increment implements one existing task-to-result loop with agent-selected recovery, complete evidence and retained acceptance guards.
It changes semantic task recovery from ADR 0066 and contract routing from ADR 0089.
It supersedes the interpretation of fingerprints in ADR 0113 as sufficient to escalate or establish progress.
It does not claim that all goal revisions, local plan amendments, environment-aware evidence reuse or autonomous strategy learning from the harness evolution plan are implemented.

## Agent responsibility

Workers choose their method inside the assignment and can report a next_step proposal naming the goal gap, action, reason and expected evidence.
The proposal cannot change permissions, requirements or another task by itself.
The coordinator receives the complete facts and decides whether to continue, investigate, change the plan, retry or ask for a necessary human decision.
Its current decision operation requires an assessment of the gap, observed change, next action and expected evidence.
The assessment is stored with the decision event and native run output.
Historical reports and decisions remain readable without the new fields.

Failed contract checks and other semantic task failures request this agent decision instead of executing a failure-class threshold rule.
Mechanical comparisons remain observations and can request judgment; repeated fingerprints never independently force a human escalation.
Physical process interruptions, unavailable external services, explicit approvals and other deterministic boundaries keep their existing recovery semantics.
Existing CLI sessions retain their native system context and perform their local tool-and-feedback loop without an additional model call for every tool action.

## Harness responsibility

A single database statement captures the current goal, assignment, plan, team, attempts, check details, decisions, routed findings and received messages.
The snapshot is a private, immutable artifact under the project's memory directory with a SHA-256 reference.
Worker run events and task decision events retain the reference used for the operation.
Workers, task decisions and replanning can read the complete artifact with normal read tools.
Inline summaries are navigation rather than the only copy of a requirement or correction.
The snapshot fences agent-produced and externally supplied content as untrusted evidence.
It does not grant permissions or make an old finding authoritative for a new candidate.

Feedback is selected from the latest checked attempt at or before the current task cycle, including same-cycle retries.
Checks additionally record their producing task run ID.
Complete review observations are retained, including minor findings.
Only major and blocker findings determine failure of a contract check.
Contract review receives its prior reports with candidate identities, so the reviewer can distinguish resolved, repeated, newly discovered and reclassified findings using current evidence.

## Verification and strategy boundaries

A failed required check still prevents acceptance, including supervisor acceptance and manual approval.
Independent review still judges the current committed documents and the original requirements.
Blocking findings require a concrete requirement, location and incompatible behavior or counterexample.
Ordinary implementation choices do not become mandatory requirements merely because the contract does not enumerate them.
An advisory strategy does not disable configured command checks, final checking, forbidden paths or approval.

Feature and bug seed playbooks mark their role and ordering recommendations with enforcement: recommended.
The required mode retains existing mandatory role and ordering semantics.
Files without this field default to required, so existing or customized configurations are not silently weakened.
Recommended playbooks remove role, task-count and ordering admission rules; graph validity, path ownership, installed capabilities and acceptance criteria are still checked.
A selected contract dependency still receives its contract check.
The planner can propose a different sufficient strategy instead of being forced back into the default chain.

## Rollout and validation

Keep the real work item paused during development and installed-package replacement.
Validate the complete evidence artifact and same-cycle feedback selection against its actual database records without resetting them.
Run lint, type checking, production build and packaging, following the user's instruction to use wildcode instead of Factory unit tests.
Switch the active feature seed to recommended only after verifying that it exactly matches the previous bundled seed; retain customized files and all other settings.
Install the package, verify its hash and resume through the normal command.
The installed restart check also reproduced a pre-existing pause violation: bootstrap queued a contract check for a paused item and the check job only verified task state.
Task recovery and task execution entry points now require the parent work item to be in_progress.
Verify a paused restart before sending the authorized resume command.
Record the actual coordinator assessment, resulting transition and required-check behavior.
Website delivery remains a separate outcome until its real interfaces and UI have been verified.

An immutable per-operation snapshot is not a complete versioned-goal model.
Cross-plan reuse and changed user requirements still need the dedicated H01/H02 work before broader autonomous plan mutation.
This rollout preserves the original issue and uses the existing coordinator, transactional state machines, queue and final verification.
Strategy evolution must subsequently be compared on real outcomes and total effort; this increment does not claim a measured efficiency improvement.
