# 0031 — A read-only task's report is judged against the change it reviewed

Status: accepted. Changes the `check.acceptance` state of section 10.3 for tasks whose role writes a review.
Found on wildcode GH #86.

## Problem

`check.acceptance` shows Jev the task's report, its checks and `diff: {stat, files}`, the task's own change. A
reviewer may not change files, so that diff is always empty. On GH #86 the reviewer approved with every criterion
marked PASS and file-by-file evidence, but Jev saw a report about `site/index.html` and a test file next to
`diff: {stat: "", files: []}`. It answered `report_consistent` 0.10 and "the review confirms only these files
changed" 0.11. F2 (0029) then replanned a correct approval, and every replacement reviewer met the same empty diff,
until `policies.max_reopens` ran out. GH #75 replanned the same way, five times.

## Decision

For a task whose role writes a review, the checks job gives `check.acceptance` the change the task reviewed: its
worktree against the default branch (`origin/<default_branch>...HEAD`). The worktree is branched from the integration
head, so this is every accepted task's merged work, the same diff the checker uses (0029). `diff.files` lists those
files, since a review has no `files_changed`. Writing tasks keep their own diff. The `diff_size` and
`forbidden_paths` checks still look at the task's own change, so a reviewer that edits a file still fails them.
