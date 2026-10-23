---
name: api-contracts
description: OpenAPI conventions for this codebase
---

# api-contracts

- Contracts live in docs/contracts/. Describe each endpoint: method, path, request, response, errors.
- Use JSON, camelCase fields, ISO 8601 times, and an error body {"error": {"code", "message"}}.
- Never change a published contract inside an implementation task; report an open question instead.
