# 0131 - Observed facts for the Check phase, and the supervisor decides what the rules cannot

Status: accepted. Applies MISSION.md and ADR 0130 to the work item's Check phase. Amends 0029 (rules C3 and C4),
0046 (doubted criteria pass), 0066 and 0123 (what the acceptance judgment sees), 0069 (a task's checkout is removed on
accept) and the Jev fallback's run scope (10.4).

## What the live runs showed

On wildcode issues #78 and #81 the factory cost 3.4–4.6 times what the one agent that wrote the fix cost, and the work
itself was 22–29% of the item's cost. The extra stages added no evidence:

- The #81 checker ran only `git log` and `grep` and reported "I did not run anything", yet C1 passed the item. Its
  report was judged from the factory's checks and the patch (0123), so the judgment could not tell verification that
  happened from verification that was only claimed. R5C relaxes task acceptance because "the checker verifies later",
  so the chain of trust ended in nothing.
- The merge, checker and bisect checkouts are fresh: no installed dependencies. In the merge checkout of #81, `npm test`
  fails with `vitest: not found`. A plan with two tasks would have failed its full checks there, bisect would have
  found the same failure at the base, and C4 would have told a person the default branch is broken.
- Judgments without Jev ran the supervisor with every tool loaded, to answer from a state in its prompt: $0.10–0.25 a
  call, about as much as the work.

## Decision

Code gathers complete, attributable facts and keeps the boundaries; models decide the rest.

1. **Observed actions.** From a run's transcript the harness lists every shell command the agent actually ran, with its
   outcome and output tail, and how often it called each other tool (`observedActions`). Task and item acceptance
   judgments get them beside the report, fenced as untrusted. The `check.acceptance` questions (catalog v4) say a
   criterion about behaviour needs evidence the behaviour was exercised, and that a report claiming verification the
   observations do not show is not consistent. The checker's observations are stored (`checker.observed`).
2. **C5: the supervisor decides.** Code still settles what the facts settle on their own: C0/C0L recover a crashed or
   limited checker, C2 reopens the tasks that bisect or the checker placed problems on, and C1 passes when the checks
   passed, the checker found everything met and every judgment agrees. Everything else that used to be a fixed outcome
   is now the supervisor's decision from the facts (C5): a check that fails at the base too (was C4 escalate), problems
   no task owns (was C3 replan), and criteria the checker claims but the judgments doubt (was a C1 pass with a list).
   Its answer is an `item_decision`: pass, recheck (the checker again, told what to verify), prepare (an agent prepares
   the integration checkout, then the full checks run again), reopen (with owners and instructions, stored as
   findings), replan, or escalate (with the question for a person). The facts are the plan, the full checks and what
   bisect saw (with output tails), the same checks in each task's worktree, the checker's observations and report, the
   judgments and the earlier item decisions.
3. **Boundaries kept in code.** A failed required check is never passed: a pass decided then is an escalation. Owners
   must be accepted tasks of the plan; none left is a replan. Preparing a checkout never changes the work: tracked
   changes and commits are undone afterwards. More than four C5 decisions in one Check round go to a person, so a loop
   that does not converge stops costing money. Without an agent supervisor (the fixed M1 planner) C5 keeps the earlier
   rules' outcome.
4. **The environment a task prepared is kept.** Ignored files a task's checkout holds (installed dependencies, caches;
   never the factory's skill or harness folders) move into the item's merge checkout when the task is accepted, and
   are copied into a later task's checkout, the checker's and bisect's probes where they lack them (entries over 2 GB
   are not copied). This executes no new command and changes no code; a check that still lacks something is a fact for
   C5's prepare.
5. **The fallback judges from its prompt only.** It runs in the `briefing` scope, with no tools.
6. **Shared evidence once.** A judgment's state keeps the report's claim (`untrusted`) apart from the evidence the
   task's criteria share (`evidence`: observations, test tail, patch). A batched fallback prompt writes a field that
   several states hold identically once, as shared state: on #84 the seven judgments of one task had repeated a 21 KB
   state seven times (92k input tokens, $0.38–0.65 a call).
7. **Planning rule.** A task that changes a shared interface owns every file that must change for the checks to pass
   with it (typed fixtures, mocks, call sites); on #84 the first plan left the web fixtures to the dependent task, so
   the first task could not pass typecheck and the supervisor had to replan (it did, without a person).
8. **Stage value.** When an item is ready for review, the ledger gets `item.value`: per stage (triage, plan, work, task
   judgments and decisions, investigate, prepare, check, item judgments and decisions) the runs, cost, agent time and
   what it changed (decisions, findings, commands it ran, judgments not confident enough to decide alone), and the work's
   share of the total. The planner sees the averages of the project's last ten items.

## The first live run (wildcode #84, two tasks)

The backend task's environment moved to the merge checkout and was copied into the frontend task's checkout and the
checker's: the frontend agent never installed dependencies, and the checker built the app, ran the server and drove
it in headless Chrome at two widths (#81's checker had run nothing). The item judgments doubted the criteria the
checker took from the tasks' evidence, so C5 asked the supervisor, which passed it citing what the harness observed.
The PR (#89) was correct: 177 tests, typecheck, build and the API checked by hand. Cost $5.31; the work was 38% of it.
The judgment fallback (before item 6) was $2.43 of it and the replan about $1.70: both are addressed above.

## Consequences

- An item whose Check phase is not a clean consensus costs one more supervisor run. In exchange a doubted pass is
  verified again or explained, and an unprepared checkout is prepared instead of escalated.
- The e2e fake scenarios that expect C3 or C4 outcomes need fake `decide item` turns; they were not updated in this
  change (the owner asked for real test-bed runs instead of the fake suite).
- Not yet done: the planner choosing a lighter process from the stage values (it only sees them), distilling how a
  project is prepared and verified into project knowledge for every role, and a single-agent baseline in tools/bench.
