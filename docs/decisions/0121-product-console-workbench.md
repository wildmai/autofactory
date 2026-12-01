# 0121 - A product-focused Console workbench

The Console made raw execution details, empty pipeline space and primary actions compete for attention.
This decision supersedes the visual layout in `docs/design/*.html` and the fixed-height prose panels in ADR 0062.
The existing routes, API contracts and execution state machines remain the source of functional behavior.

The workbench uses a persistent workspace sidebar on desktop and compact navigation on narrow screens.
Shared tokens define typography, surfaces, focus rings, controls, tables and restrained status colors.
The Monitor gives active pipeline lanes more space and places project conversation directly with the work area.
Empty stages become compact rows on phones.
Attention that requires action moves ahead of the pipeline on narrow screens.
Role selection becomes a compact dropdown on smaller screens so the editor stays close at hand.

Run details show completed-task progress, a vertical dependency-ordered task list and a short preview of long reports.
Every preview offers the complete original text through a native disclosure.
Acceptance criteria show their result first and reveal their score and full wording on demand.
Messages render safe GitHub-flavored Markdown with embedded HTML disabled.
Conversation prose uses document scrolling, while code, tables and live transcripts retain their own appropriate overflow regions.

Settings show one category at a time while retaining the same in-memory settings draft across category changes.
Connection diagnostics, status mapping and additional tracker forms are available on demand.
Runs support searching by issue, title or state.
System fonts avoid an external font request during startup.
The Markdown engine has its own production chunk.

Validation is scoped to the Console.
Renderer unit tests cover semantic Markdown, unsafe HTML and URLs, and complete report disclosure.
Browser coverage exercises the existing operations and adds desktop hierarchy, keyboard tabs, work search, settings draft retention and all primary screens at a 390px viewport.
