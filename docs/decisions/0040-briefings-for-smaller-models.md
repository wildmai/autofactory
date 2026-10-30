# 0040 — Briefings say where to start and how to work, and goals are written for a newcomer

Status: accepted. Extends section 8.3 (worker prompt assembly) and the seed role prompts of section 9. Asked for by
the operator: with a cheaper model, wildcode runs took longer and did worse.

## Problem

On wildcode GH #132 (Opus) the frontend task was told to "apply the visual refresh from the spec" without the
spec's path (it was only inside T1's summary), had no view of the repository, and its role prompt asked it to
"build against the API contract in docs/contracts/" and "run the accessibility lint", neither of which the static
site has. A strong model recovers from that in a few turns; a smaller one spends its turns searching and guessing.
The plan also split one area's change over two frontend tasks.

## Decision

1. **Start here.** Each dependency in the briefing carries the files it changed, and the briefing lists them
   (deduplicated, at most 40) under "Start here", to read first.
2. **How to work.** Every briefing has four numbered steps: read the start files and the ones the goal names, make
   the smallest change inside the paths in the project's style, run the checks, and report evidence per criterion.
   A read-only task (a review) gets review steps instead, ending in one summary line per criterion and
   `criterion_id` on each finding, which is what 0039's per-criterion claim reads.
3. **The project.** The briefing ends, before the issue, with the top two levels of `git ls-files` (at most 120
   entries) and the first 1,500 characters of the README: the map the supervisor already plans from.
4. **Goals for a newcomer.** The supervisor's plan instructions say to write each goal with the files to read, the
   files to change, what to do and what done looks like, by path; to use the playbook's required roles and one task
   per area; and to restate the criteria a task must meet.
5. **Seed role prompts** keep only role judgment and assume nothing about the project: an API contract only when
   the plan has one, the project's own test style, a 320px layout and keyboard access for frontend, severity
   meanings and "approve unless a blocker or major remains" for the reviewer, a one-page spec under docs/specs/
   for the analyst. `config/` updates seed roles nobody edited (0035).

## Not done

A repository's own `CLAUDE.md` (or `AGENTS.md` for Codex) is read by every agent and is the strongest lever an
operator has; the factory does not write one for them.
