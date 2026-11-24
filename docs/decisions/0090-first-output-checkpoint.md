# 0090 - First output checkpoint for writing tasks

GH #35 spent over an hour reading and probing without a content engine change in its task paths.
The backend attempt's only implementation write was rejected because Claude Code required a `Read` tool call before writing the existing file.
The interrupted CLI left a transcript without a result or usage receipt.
The work item escalated after restart, with its unrecorded usage described as zero spend.

The existing work-turn cutoff detects extra tool calls after green configured checks.
Writing tasks with a long work window also get a first output checkpoint after 12 minutes, independently of the project's check configuration.
The factory compares the current Git state with the attempt's starting worktree and looks for new content or commits within the task paths.
Tool calls, paths outside the task policy, and changes left over at the start do not satisfy the checkpoint on their own.
For Claude Code writing tasks, the briefing asks the worker to use `Read` before editing an existing file and to keep temporary probes in its scratch directory.

On a missed checkpoint, the factory ends the work turn and gives the same session up to three minutes to report existing evidence without tools.
The report stays in the ledger and Act treats the attempt as stopped without output.
The supervisor can choose a different approach once, after which another missed checkpoint follows the existing standstill escalation.
Read-only work and tasks with a shorter work window keep their existing deadlines.

The first infrastructure interruption can still recover automatically.
When a repeated interrupted attempt has no recorded usage, Act records that fact and waits before another retry.
