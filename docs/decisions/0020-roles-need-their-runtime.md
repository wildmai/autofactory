# 0020 — Plans only use roles that can run on this host

Status: accepted (live run on 189-sketch/wildcode GH #48)

## Problem

The deployer role has `workspace: container`, so it always runs through the container runtime (Docker). The
supervisor's role catalog listed it on every host, and the feature playbook's default chain ends with "deployer
preview", so the GH #48 plan ended with a deployer task. The host has no Docker (`factory doctor` warns about this).
The task failed with `spawn docker ENOENT`, R2 retried it, and the item escalated after every other task had been
accepted.

## Decision

- At start the orchestrator runs `$FACTORY_CONTAINER_RUNTIME version` once and records whether a runtime is there
  (`ctx.containerRuntime`).
- A role with `workspace: container` is unavailable when there is no runtime (`roleUnavailable`). The supervisor's
  role catalog marks it "not available on this host … do not assign it". Plan validation rejects a task that uses
  it ("cannot run here: it runs in a container and docker is not installed"), so the supervisor re-plans without it.
- If a container run still finds no runtime, the adapter names it: `container runtime docker not found: this role
  runs in a container`. It no longer shows the raw `spawn docker ENOENT`.

## Not changed

Playbooks still name the deployer in `default_chain`; it is a suggestion. A playbook that *requires* a container
role on a host without Docker can never be planned. None does today. The runtime is checked once at start, so after
installing Docker, restart the factory.
