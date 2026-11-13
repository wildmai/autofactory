# 0073 — Compact briefings, and resumed sessions get only what changed

Status: accepted. Changes section 8.3 (prompt assembly) and section 11 (supervisor briefings, the 40K cap).

## Problem

- A replan briefing printed the old plan and every task's latest report as indented JSON. The largest stored
  briefing was 37K of the 40K cap: 18K of task reports and 9K of plan JSON.
- The supervisor's decide briefing ended with the whole report as JSON, after the same evidence per criterion it
  had just listed.
- A rework cycle resumes the task's session (the agent remembers its work), but was sent the whole briefing again:
  goal, criteria, paths, project map, README, team, handoffs and the issue, which the session already held.
- `capBriefing` cut the briefing's tail when it was still too long. The tail is the issue and the output rules.

## Decision

- **Replan facts, not JSON.** The plan being replaced is its summary, assumptions and one block per task (goal,
  paths, order, criteria). Each task's report gives status, summary, files, the criteria the agent says are not met
  with their evidence, open questions, risks and findings; an accepted task gets one line and its files. Decisions
  collapse repeats (`(×3)`). Each has a reduced form for the cap. A replan is told to converge: keep accepted tasks,
  change only what the reports and decisions show is wrong, add no re-verification tasks, and change the approach
  when the same plan would fail the same way.
- **Decide facts.** The report in a decide briefing is status, summary, files, commands, questions, risks, findings
  and follow-ups as text.
- **Sections.** Worker and checker briefings are named sections. Each run stores the section hashes of its full
  briefing on its `run.started` event (`briefing`), with the fence nonce left out of the hash. A run that resumes a
  session (a rework, retry or reopened task; a later checker round) is sent a heading, one line saying the session
  holds the briefing, and only the sections that are news by nature (rework, findings, recheck, changed settings) or
  whose text changed (an edited issue, a new comment, a changed team state). With no stored hashes (runs from
  before), or a new session, the whole briefing goes. `resumed_with` on the event lists what was sent.
- **The cap protects what matters.** After the drop order, the largest section that is not the header, the facts,
  the issue, the rules or the output is cut from its end, with a note.

## Consequences

- A resumed session relies on the CLI keeping the session. One that lost it fails the run, and R2 retries it with a
  fresh session and the whole briefing.
- Tests: engine briefing (resume sends the rework only; the cap keeps the issue and the output), sections, the
  orchestrator replan sections and report facts.
