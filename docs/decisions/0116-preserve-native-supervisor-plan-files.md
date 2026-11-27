# 0116 - Preserve native Claude Code plan files

GH #54 configured Write and Edit for the Supervisor.
Factory forced Plan mode and also added both tools to its whole-tool deny list.
Claude Code 2.1.325 successfully created and edited its own native plan file in a disposable checkout when those two synthetic denies were absent.

Supervisor planning in native Plan mode keeps Write and Edit available for Claude Code's plan file.
Published deny rules continue to apply.
Factory leaves generic write auto-approval to Claude Code's Plan mode instead of approving project writes from the role's allow list.
An explicitly configured Claude Supervisor using default or acceptEdits with a writable workspace receives its configured mode and rules in a detached checkout.
That checkout is discarded after the invocation.
Repository deliverables go through assigned tasks.
The new behavior applies to Claude Code Supervisor operations and its sample run.
Other control roles and independent verification retain their read-only boundary.

Existing published roles keep their permissions and deny lists.
New Supervisor defaults allow native plan files while retaining Plan mode.
The role editor explains the effective mode and distinguishes native plan files from disposable worktree edits.
