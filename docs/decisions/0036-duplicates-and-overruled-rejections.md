# 0036 — A duplicate is open work only, and a person can overrule a rejection

Status: accepted. Adds two rows to the section 6.1 table (`rejected + command.replan`, `rejected + command.type`),
narrows its `duplicate ≥ auto` guard to open work items, extends section 7.3 (the poll reads comments on a rejected
item's issue) and section 7.5 (a colon after the command word). Found on wildcode: GH #112 stalled, a person closed
it and opened GH #118 with the same text, the factory rejected #118 as "Duplicate of 112", and
`/factory replan: #112 has closed by user` on #118 got no answer.

## Problem

1. **A closed issue made its successor a duplicate.** Jev's duplicate question lists only open work items, but the
   supervisor's triage (used when Jev is unsure, or absent) answers `duplicate_of` as free text with no candidate
   list and no check. It named #112, cancelled two minutes earlier, and the auto rule rejected #118.
2. **Nothing read the reply.** The poll reads comments only on unfinished items. `rejected` is final, so the
   `/factory replan` comment on #118 was never read and never answered. (A webhook would have delivered it, and the
   state machine would then have refused it: no row leaves `rejected`.)
3. **`/factory replan:` is an unknown command.** The colon stays on the command word.

## Decision

1. **Only open work is a duplicate.** `routeTriage` resolves `duplicate_of` against the project's work items that
   are not `done`, `rejected`, `cancelled` or `failed` (`GH #112`, `#112`, `112`, an issue URL, or a Linear key).
   No match: the duplicate is dropped and logged, and triage routes as if it named none. A match is stored and
   posted by its key (`Duplicate of GH #112`). The supervisor's triage briefing lists those open items (newest 20,
   titles fenced as untrusted text) and says `duplicate_of` must be one of their keys or null.
2. **A person can overrule a rejection.** In `rejected`, `/factory replan <note>` from someone with write access moves
   the item to `planning` with the note in the supervisor's plan briefing. The item keeps its kind when it can be
   built; an `out_of_scope` item becomes a `feature`. `/factory type <kind>` does the same with that kind, as in
   `awaiting_human`. Other commands are still refused with a reply.
3. **Comments on a rejected item are read.** A rejected item's issue stays open and labelled, so a new comment lists
   it in the poll; the poll then reads its comments too. Rejected items whose issues did not change cost nothing.
4. **`/factory replan: note` reads as `/factory replan note`.** A trailing colon on the command word is dropped.

## Not changed

`cancelled`, `done` and `failed` stay final: a command there is answered with "does not apply". To start over on
a cancelled item, open a new issue; it is no longer a duplicate of the cancelled one.
