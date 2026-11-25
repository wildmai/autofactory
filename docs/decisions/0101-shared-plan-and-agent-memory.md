# 0101 - Shared issue plan and per-agent execution memory

An issue has one approved plan shared by every agent.
Each assigned task has its own execution TODO with separate entry criteria, outputs and verified exit criteria.
The issue plan describes ownership and dependencies across agents.
The local TODO tracks convergence within that assignment.

Factory publishes JSON memory under its own project directory.
The shared plan records the objective, task states, dependencies and each task's verified TODO progress.
Each task has a separate JSON document containing its assignment, complete execution plan, verified steps and latest blocking evidence.
Both documents include the plan ID, event revision and generation time.
The event ledger remains the source for transitions and verified completion.
Agents propose their TODO through the existing Plan contract and produce evidence through their normal reports.

Every invocation receives a fresh compact shared-plan summary and paths to its JSON documents.
The documents refresh after TODO events and task decisions.
A database advisory lock serializes concurrent publishers for an issue, and atomic file replacement keeps readers from seeing partial JSON.
Containers receive a read-only mount for the memory directory.
Factory stores these documents outside the generated application's repository.
