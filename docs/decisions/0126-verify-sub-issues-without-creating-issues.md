# 0126 - Verify sub-issues without creating issues

Status: accepted. Amends the binding verification of section 7 (GitHub checks).

## Problem

The GitHub binding's "Sub-issues API" check created two issues ("factory: sub-issue check" and its child), linked,
unlinked and closed them, on every verification. On wildcode that left #76 and #77 in the tracker before the first
real issue (2026-12-15), and every re-verification adds two more to a project people read.

## Decision

- The check lists the sub-issues of an existing issue (the most recent of the last 20 that is not a pull request):
  `GET repos/{repo}/issues/{n}/sub_issues` answers 200 where the API exists and 404 where it does not.
- Only a repository with no issue yet gets the old write probe: create, link, unlink and close two scratch issues.
- Linking needs Issues: write, which the Labels check already proves; a link refused later fails its outbox row and
  shows in Attention, as any other tracker write.

## Consequences

Tests: packages/trackers/test/trackers.test.ts (an existing issue is read and nothing is created; a repository
without issues still gets the write probe).
