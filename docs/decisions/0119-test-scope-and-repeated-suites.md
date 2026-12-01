# 0119 - Select test scope and stop repeated full suites

GH #63 spent most of its second frontend invocation rerunning the full suite to investigate an intermittent server test failure.
Intermediate TODO probes also executed the configured suite even when its result was optional.

Factory assesses a TODO's test requirements before running its test check.
An intermediate step without a test criterion defers the suite and records a skipped result.
An intermediate behavior step can verify changed test files with Node, Vitest or Jest when its configured command can be narrowed safely.
Deleted tests, unsupported commands and steps with no identifiable changed tests retain the full check when test evidence is required.
A criterion explicitly naming the configured suite retains that command.
The final TODO, task and integration gates retain the configured full suite.
Focused and full commands have separate cache entries.
The scope, changed files, selected command and reason are recorded before execution and included in the result.

TODO, task and integration checks use the same filtered environment.
Cached passes bind to the clean Git tree, check name, command, Node version, platform, architecture and a hash of the execution environment.
Old cache keys are deliberately incompatible.
A check that changes its candidate cannot populate the pass cache for its starting tree.
Projects can continue disabling cache for custom checks whose external inputs are not represented by these keys.

Task, checker and investigation invocations receive the configured full test command.
The existing harness progress monitor ends work and collects a tool-free report when the agent attempts a shell loop over that command or repeats it on unchanged candidate inputs.
Candidate fingerprints include committed contents and the actual contents of modified and untracked files, including shell edits.
Dependency installation invalidates the invocation's repetition history.
Explicit test files and test-name selectors remain available for focused diagnosis.
Codex command-start events enter the same monitor, and duplicate call events are counted once.
Factory still verifies the submitted candidate before acceptance.

Verification covers the failing probe scenario through the real orchestrator and fake CLI, focused TODO checks followed by a full final gate, cache invalidation, and a CLI invocation stopped during a repeated-suite loop.
