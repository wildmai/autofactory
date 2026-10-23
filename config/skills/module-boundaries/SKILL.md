---
name: module-boundaries
description: Map of modules and who owns them
---

# module-boundaries

- Name the directories each task may touch; tasks that run at the same time must not share a directory.
- Shared types go in a contract task, not in parallel tasks.
