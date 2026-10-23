---
name: db-migrations
description: Safe, reversible schema changes
---

# db-migrations

- Every migration has an up and a down.
- Add columns as nullable or with a default; backfill in a separate step; never drop in the same release.
- Flag any data migration as high risk in the report.
