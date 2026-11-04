# 0056 — A directory in allowed or forbidden paths covers what is under it

Status: accepted. Clarifies section 14 (`forbidden_paths`) and 0025 (role denies); no schema change.

## Problem

Paths are matched with picomatch, which reads `tests/` or `tests` as that exact path, not as the directory. Planners
write directories the way people do. On GitHub (`wildcode-footer-contact`, #255, Haiku 4.5) the tester was allowed
`tests/` and asked to create a test in `tests/`. It did, and `forbidden_paths` failed with "1 file(s) outside
allowed paths: tests/email-contact-footer.test.mjs". P1 replanned the item: an extra supervisor and tester run,
$1.35 against $0.82 for the same task before, and five more minutes.

The same reading made a forbidden `secrets/` or a role's denied `infra/` forbid nothing.

## Decision

Every place that matches a file against these globs reads them through `pathGlobs` (`@factory/contracts`):

- `dir/` means `dir/**`.
- A pattern without glob characters means that path, or everything under it when it is a directory (`site` covers
  `site/a.html`, not `sitemap.xml`).
- A leading `./` is dropped, and an empty pattern is ignored.

That covers the `forbidden_paths` check (allowed and forbidden), role denied paths, P1's widening of a kept task
(0049) and the routing of findings to the task that owns a file (0028). Stored paths are not rewritten. Plans and
issues show what the planner wrote.

## Consequences

- A forbidden or denied directory written without `/**` now forbids what it names. A project that wrote one and
  relied on it matching nothing would see tasks fail that passed before. That is the intended reading.
- The plan's overlap check already compared literal prefixes, so `tests/` and `tests/**` overlapped before and still
  do.
