---
name: security-review
description: Common injection and auth mistakes
---

# security-review

- Check every new input for injection (SQL, shell, path, HTML) and every new endpoint for an auth check.
- Secrets never appear in code, logs or tests.
