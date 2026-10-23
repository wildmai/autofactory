---
name: api-contract-first
description: Require a contract task before parallel frontend and backend work
---

# api-contract-first

- When a change needs both UI and server work, add an architect task that writes docs/contracts/<feature>.md first.
- Frontend and backend tasks depend on the contract task and may run in parallel after it.
