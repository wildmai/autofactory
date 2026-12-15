# Mission

> autofactory 本质上是一个经过精心组织和编排的多 agent 协同系统，遵循自我决策、自我进化的原则，自动交付可靠的成果，
> 目标是 1+1>2，不能是引入了多个 agent 后，还不如单个 agent 的效率和质量；是希望能通过 autofactory 的机制，
> 实现无人值守，自组织、自进化的智能软件工厂。
>
> 下一步该干什么完全由模型决定（Jev + LLM），不是由规则决定，尽量减少硬编码的规定。
>
> — the project owner, 2026-12-15

This file states what the factory is for and the principles every change is judged by. It is read before plan.md:
where plan.md's rule-driven control flow (sections 3 and 6.3) conflicts with it, this file and
[ADR 0130](docs/decisions/0130-models-decide-code-keeps-boundaries.md) apply.

## What the factory is

An unattended, self-organizing, self-evolving software factory: a carefully orchestrated team of agents that turns
issues into reliable, verified changes without a person in the loop, and gets better at it from its own record.

## The bar: 1+1>2

On the same issue, the factory must never be slower or produce lower quality than one capable agent working alone.
Every extra agent, stage and judgment has to earn its place with value a single agent cannot give itself — above all
independent verification — in proportion to the time and money it costs. A stage that adds cost without changing a
decision, catching a defect or producing new evidence is a defect of the factory.

## Principles

1. **Models decide, code executes.** What happens next is decided by models: Jev for fast typed judgments, LLM agents
   for reasoning with the full facts. Code gathers complete and truthful facts, carries out decisions, keeps the record
   and holds a small set of hard boundaries. A new hard-coded rule needs a reason it must be a boundary (below), not a
   judgment; where a rule decides what a model could decide with the facts, prefer giving the model the facts.
2. **Facts over claims.** Decisions rest on what the harness observed — commands actually run and their exit codes,
   diffs, check logs, outputs — not only on what an agent says it did. The factory's job is to make those facts
   complete, attributable and visible to whoever decides.
3. **Independent verification is the core value.** A single agent grades its own work; the factory exists to verify
   work independently, with real evidence, and with a depth that fits the risk.
4. **Self-organizing.** How heavy the process is for a task — which roles, which stages, which judgments — is chosen by
   models from the task's facts and from what each stage has been worth before, not fixed per kind of work.
5. **Self-evolving.** The factory learns from its own ledger: how a project is prepared, run and verified; which stages
   and judgments paid off; which decisions were later overturned. What it learns flows back into later decisions
   without a person having to write it down.
6. **Low cost, high efficiency, measured.** Each stage's cost, time and value are recorded; improvements are proven
   against a single-agent baseline and against earlier runs, not assumed.
7. **Generic core.** The core workflow and harness work for any project and task. What is specific to one project
   lives in prompts and project knowledge, never in factory code.
8. **Unattended by default.** A person is asked only for what only a person can give: approval the project requires,
   information only the author has, or a decision the project reserves for people. The factory's own uncertainty or
   confusion is not a reason to stop; it is a reason to gather facts and decide again.

## Boundaries that stay in code

These are not judgments and are not handed to a model:

- Security: secrets never reach agents or logs; untrusted text is fenced; tool and path denies hold.
- Integrity: state changes only through `engine.transition()`, in one transaction with its events and outbox rows;
  every external side effect is a job or an outbox row.
- Irreversible or outward actions follow the project's policy: nothing merges to the default branch, deploys to
  production or writes to a tracker except as configured and recorded.
- A required check that fails is a fact no decision can overrule into acceptance.
- Agents run only through the CLIs in packages/harness; Jev is the only model over HTTP.

## How we know it works

- Per-stage value from the ledger: cost, time, and whether the stage changed a decision, found a defect or produced
  new evidence.
- The benchmark (tools/bench) compares the factory with a single agent on the same tasks, with hidden verification.
- Real issues on a real test repository (currently wildcode, used only as a test bed) expose weak points; each
  finding is fixed generically, never by tailoring the factory to that repository.
