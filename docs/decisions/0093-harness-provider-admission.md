# 0093 - Provider availability before agent work

GH #35's restored supervisor showed only session initialization while Claude Code repeatedly emitted `system.api_retry` events.
The configured local model gateway was not listening.
These events were retained in the raw transcript but omitted from the monitor.

Every provider retry must be visible as an error event with attempt, status and delay, without credentials or response bodies.
Three initial request failures before any model response end the invocation with `harness_api_unavailable`.
An unavailable provider cannot complete a report-only or schema-repair turn, so neither is started after this failure.
The caller retains the existing environment recovery and escalation path.
Cancellation still takes priority, and usage and the raw transcript remain recorded.

A successful initial response admits the agent to normal execution.
Retries after productive model output remain visible and retain the existing overall timeout and report handling.
A short transient failure that recovers before the third initial retry does not block work.
