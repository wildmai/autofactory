# 0130 - Models decide the next step; code keeps the facts and the boundaries

Status: accepted (direction). Amends plan.md sections 3 and 6.3; builds on 0114. See [MISSION.md](../../MISSION.md).

## Problem

plan.md section 3 says code owns control flow and section 6.3 lists Act rules that choose the next step from
thresholds and failure classes. Since then the factory has moved semantic decisions to agents (0114 replaced the
failure-class rules R9–R12 with a supervisor decision), but many paths still decide by hard-coded rule. Live runs on
wildcode (GH #78, GH #81, 2026-12-15) showed what that costs:

- A failed integration check in a fresh worktree (`vitest: not found`) would be bisected, found failing on the default
  branch, and escalated by rule C4 as "a person has to fix the branch first", although the facts show an environment
  that was never prepared, which an agent could fix.
- Rule C1 passed a checker that ran two read-only commands and inferred the rest, because it reads the report's status
  and the judgments, not what the checker actually observed.
- The process was equally heavy for an XS bug as for larger work: a triage, a plan, six task judgments, a checker and
  seven item judgments, none of which changed a decision, cost about 4× the run that wrote the fix.

The project owner's direction: what to do next is decided by models (Jev and LLM agents), not by rules; hard-coded
rules are kept to a minimum.

## Decision

- **Models decide.** At every point where the factory chooses what happens next — accept, rework, retry, replan,
  investigate, prepare an environment, verify deeper, escalate — a model decides from the facts: Jev for typed
  judgments, an LLM agent where reasoning over evidence is needed.
- **Code supplies facts.** Code's job at a decision point is to give the deciding model complete, truthful and
  attributable facts: what the harness observed (commands run, exit codes, output tails, diffs, check logs), what each
  agent claimed, and history. Self-reported evidence is marked as a claim, observed evidence as an observation.
- **Code keeps boundaries.** Only the boundaries listed in MISSION.md stay as hard rules: security, state integrity,
  the project's policy for irreversible or outward actions, and that a failed required check cannot be accepted.
- **Rules become defaults or guards, then go.** An existing rule that makes a judgment is replaced, as its area is
  worked on, by a model decision with the facts the rule used; deterministic shortcuts stay only where they provably
  give the same answer at lower cost (for example, nothing to decide), and their effect is measured.
- **Every change is measured against the mission's bar.** A replacement must show, on real runs and the benchmark,
  that it is no worse in quality, cost and time than what it replaces.

## Consequences

- Sections 3 and 6.3 of plan.md describe the starting point, not the target; new work follows MISSION.md and this ADR.
- The rule tables (R2–R14, C0–C4, routing thresholds) are migrated area by area, each with its own ADR and tests; this
  ADR does not remove any rule by itself.
