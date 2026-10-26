# 0024 — The factory can merge its own PR, and can run as a service that restarts itself

Status: accepted

## Problem

The goal is that only clarifying questions need a person. Two steps still always did:

- **Merging.** Section 11.3 says a person merges, or `/factory approve` merges when `merge_on_approve` is on. Neither
  was implemented: no tracker op merged a PR and nothing sent `pr.merged`, so every item stopped at
  `awaiting_approval` until someone approved it and merged by hand (GH #55, #60).
- **Running.** `factory start` runs in a terminal. When it stopped, nothing restarted it, and new issues were not
  picked up (on 2026-10-26 GH #54 waited because the factory was not running).

## Decision

- **`policies.auto_merge`** (default `false`). When it is on, the code host is GitHub, and the plan did not set
  `needs_human_approval`, the integrate job queues a `pr.merge` outbox op in the same transaction as `pr.ready`, after
  the ready PR. That only happens after every task is accepted and the full checks passed on the integration
  branch. `pr.merge` squash-merges through `PUT /repos/{repo}/pulls/{n}/merge` with the PR title as the commit title.
  When it is sent, `onSent` applies `pr.merged`, so the item goes `awaiting_approval → done` (sub-issues close,
  done comment). The ready comment says the factory is merging. If GitHub refuses (branch protection, required
  reviews, a conflict), the outbox retries and then raises attention; the item waits in `awaiting_approval` for a
  person, as before.
- **`factory service install | uninstall | status`** writes `~/.config/systemd/user/software-factory.service`. It
  runs the same node, loader and script as the CLI that installed it (`start --no-open --log-format json`) with
  `FACTORY_HOME` and the installer's `PATH` (so `claude`, `codex`, `gh` and `git` resolve), `Restart=always`, and
  enables it with `systemctl --user enable --now`. `loginctl enable-linger` keeps it running after logout; the
  CLI says so but does not run it.

## Not changed

`merge_on_approve` is still not implemented: with auto-merge off, a person approves and merges. The default stays
off, because merging to the default branch is the project owner's call.
