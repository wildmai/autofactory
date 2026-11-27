# 0109 - Protect Factory credential files and run records

Date: 2026-11-27.

## Evidence

A fresh installed wildcode planner read `projects/wildcode/project.env` through Claude Code's built-in Read tool.
The real GitHub credential appeared in its tool result and Factory transcript.
The previous cwd-relative `.env*` rule did not cover Factory's named credential files outside the run directory.
The issue was paused before further work.

## Decision

Use filesystem-wide Claude Read deny patterns for `.env*`, `factory.env*`, `project.env*`, private key files and SSH keys.
Add an explicit Factory norm directing agents to supplied metadata and brokered tools instead of operator credential files.
Apply known environment-secret replacement and GitHub credential-format replacement to CLI stdout before persisting or parsing events.
Apply the same replacement to returned stderr and existing argv redaction.
This protects both adapters' Factory records, including credentials discovered in tool output rather than supplied in the agent environment.

The absolute `//` pattern follows [Claude Code's permission syntax](https://code.claude.com/docs/en/permissions.md).
Built-in Read restrictions are not an operating-system sandbox and do not guarantee protection against arbitrary subprocess file access.
Record redaction does not remove credentials already delivered to a provider or replace credential revocation.

## Verification

A real Claude Code 2.1.325 invocation read a public fixture successfully while both parent and sibling Factory credential files were denied.
Only synthetic credentials were used in this verification.
The synthetic GitHub credential in the public fixture was absent from the persisted Factory transcript.
The run completed successfully and reported both protected reads as blocked.
No unit tests were executed, following the user's request for real project verification.

The affected Factory transcript and its exact native session transcript were scrubbed locally using the known configured secret values.
A read-only database inspection found zero matching credential rows in events, runs, channel messages and judgments.
The operator must revoke and re-authorize the exposed GitHub credential because local cleanup cannot retract the earlier provider context.
