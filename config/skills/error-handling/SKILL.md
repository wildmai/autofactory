---
name: error-handling
description: Error types and logging rules
---

# error-handling

- Throw typed errors; map them to HTTP status codes at the edge only.
- Log once, where the error is handled, with ids but never secrets or personal data.
