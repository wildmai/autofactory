# 0105 - Review large committed contracts and recover verification

GH #35 escalated after its architect completed the requested corrections and the engineering checks passed.
Contract alignment rejected documents above 48,000 aggregate bytes before invoking a reviewer.
The failure was classified as unavailable review evidence and escalated to a person.
Retrying that state also reran the successful architect rather than retrying verification.

## Decision

The byte threshold selects evidence delivery and never determines contract validity.
Small committed documents remain inline in a tool-free review.
Large documents are published in full as a Factory-owned immutable evidence artifact under the issue memory directory.
The reviewer receives read-only tools, the pinned commit, original paths and original source line numbers.
All document content remains fenced as untrusted evidence.
The review keeps its existing time and cost bounds, schema validation and requirement-alignment rules.
No contract or requirement is shortened, skipped or automatically approved because of its size.

When the sole required failure is an unavailable contract review, retry can reuse a successful report from the same task cycle, role version and harness.
Reuse requires the checked commit to remain HEAD and a clean working tree, including untracked files.
A zero-cost attempt records the source run and proceeds through the normal checks and acceptance path.
Its new timestamp separates the new check batch from the failed historical batch.
Changed candidates and substantive requirement conflicts continue through normal execution or rework.

## Verification

The old implementation reproduced escalation without invoking the reviewer for a large committed contract.
End-to-end scenarios require the complete artifact, including its final requirement, to reach read-only review.
Unavailable review recovery must invoke no additional architect calls on an unchanged candidate.
Dirty candidates must enter normal validation and include their newly committed evidence.
Both small and large contradictory contracts must hold developers until the architect corrects them.
