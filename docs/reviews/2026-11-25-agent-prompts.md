# Agent prompt and tool audit

The audit covers the ten source templates, the ten published runtime role versions, the shared harness instructions and the task-specific prompts observed during GH #35.
The runtime snapshot before publication is saved locally in `dist/role-prompts-before-01110.json`.

## Baseline findings

| Role | Published version | Observed gap | Updated role contract |
| --- | --- | --- | --- |
| Analyst | 4 | Published criteria wording omitted stable requirement IDs. | Identify authoritative inputs and produce scoped, observable requirements with stable IDs. |
| Architect | 3 | Published prompt omitted the source template's requirement-to-contract mapping and boundary checks. | Resolve owned contradictions and trace defaults, limits, error precedence and fallbacks before implementation. |
| Backend | 3 | Server-only wording and unconditional full-suite instructions did not describe browser library work or individual TODO completion. | Implement assigned application logic, verify the current step and route concrete external conflicts. |
| Frontend | 4 | Custom instructions required committing before verification and borrowing mutable dependencies from another worktree. | Verify its own candidate, use approved bootstrap procedures and retain scoped visual, responsive and accessibility evidence. |
| Tester | 3 | Completion rules did not distinguish intentional reproduction failures from defective tests. | Collect actual tests, distinguish expected failing reproductions and provide reproducible evidence. |
| Reviewer | 3 | Structurally valid empty rejection findings were accepted. | Produce consistent verdicts with actionable problems, evidence and corrections. |
| Checker | 3 | Published prompt repeated all checks even when the same candidate already had accepted execution evidence. | Reuse exact-candidate results and verify the merged user flows with evidence. |
| Deployer | 2 | Preview prerequisites and proof of the actual deployed candidate were implicit. | Require the authorized preview target and observed smoke results before claiming completion. |
| Supervisor | 5 | Published prompt requested direct commands that the decision scope prohibits and did not distinguish completed steps from incomplete parents. | Decide from ledger facts, use bounded worker investigations and issue criterion-specific rework instructions. |
| Liaison | 2 | The prompt did not explicitly align repository reading with a briefing-only invocation. | Match an explicit user intent to a ledger-supported action within the invocation's scope. |

## Runtime evidence

The plan reviewer emitted `request_changes`, summary `placeholder2`, and no findings.
This incorrectly sent another planning turn to the worker.
Review output now has its own exit gate and one correction turn in the reviewing agent's session.

The first TODO completed a signature probe but reported the parent task as partial with a five-minute wait despite no external blocker.
Current-step completion now requires done with no wait when its own criteria have evidence.

The same read-only TODO was blocked by zero project tests even though implementation and tests were later planned steps.
Command-only intermediate steps record that missing execution as informational.
Test-proving steps, the final TODO and final task acceptance still require real tests.

The machine restarted at 09:42 Asia/Shanghai and interrupted the supervisor.
The database, Factory and model gateway were all stopped after that restart.
Model gateway CLI recovery and its existing login-autostart option were verified separately from task quality.

## Tool defaults

Analyst and architect roles have repository reading, scoped document editing, command and research tools available.
Backend, frontend and tester roles have the file tools and command execution needed for implementation and project checks.
Reviewer and checker roles have reading and verification tools with their existing write restrictions.
Supervisor and liaison control invocations retain the mode-specific read-only or briefing-only boundaries.
The deployer retains preview-only deployment duties.

An assigned MCP server now grants its tool namespace automatically.
Explicit deny rules and tool-free report phases remain effective.
Architect seed permissions no longer separately deny source edits when the assigned task authorizes them.
Optional MCP examples requiring installation or credentials are not treated as configured services.

## Publication and verification

Source changes do not silently overwrite customized published role versions.
Updated runtime prompts are published through the role-version API with the existing tool, workspace, model and budget settings.
Already-running sessions retain their loaded role definition.
Planned tasks retain their pinned prompt version; new control runs and new plans select the current published prompt.
The Factory release's step and review exit gates apply independently of that pinned role prompt.

Verification covers caller-defined output correction, empty review rejection, completed-step status correction, phase-specific test evidence, MCP permission compilation and role-version preservation.

On November 25, version 0.11.10 was installed globally and matched the running health endpoint and staged CLI bundle.
All ten updated prompts were published and read back through the role-version API.
Published versions are analyst 5, architect 4, backend 4, frontend 5, tester 4, reviewer 4, checker 4, deployer 3, supervisor 6 and liaison 3.
Existing tool rules, permissions, workspace, model and effective budget settings were verified unchanged.
The full eleven-case TODO end-to-end run and 83 targeted unit tests passed.
