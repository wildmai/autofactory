# 0057 — One instance, a folder per project

Status: accepted (2026-11-04). Changes 0016 (the project file and its token) and where section 11.3's clones live.

## Problem

One factory already runs many projects at once: they are rows in its database, each with its own settings. The files
did not follow. `factory init` wrote one `factory.yaml` into the home and put that project's GitHub token in the
instance's `factory.env`, so a second project had nowhere to keep its file or its token. Run files from every
project were mixed in `<home>/runs` and `<home>/artifacts`, and clones sat in `<home>/workspaces/<slug>`. The
operator asked for one instance on one port serving several projects, with each project's settings, secrets and
outputs kept apart.

## Decision

Each project has a folder in the home, named by its slug:

```
<home>/                       (~/.factory, or --home / FACTORY_HOME)
  factory.env                 the instance: secret key, admin token, port, database, FACTORY_FEISHU_CLI
  postgres/  logs/
  projects/<slug>/
    factory.yaml              the project's settings
    project.env               its tokens: FACTORY_GITHUB_TOKEN, FACTORY_LINEAR_TOKEN
    workspace/                its clone and worktrees
    runs/<run-id>/            transcript and check logs; run/ holds what the CLI was given (prompts, settings,
                              MCP config with resolved secrets, scratch)
    test-runs/                role test and retro clones
```

1. `factory start` imports every `projects/*/factory.yaml` as before, re-applying a file only when it changed. The
   slug is the folder's name. A file without `project.slug` gets it. A file with a different slug is skipped with a
   warning, because its clone and runs would go to another folder. `--config <file>` still imports that one file and
   nothing else. A `factory.yaml` left in the home by an earlier version is still imported.
2. A project's tokens come from its `project.env`, and otherwise from `factory.env`, so one `gh` login can serve
   every project.
3. `factory init --repo owner/repo` writes `projects/<slug>/factory.yaml` and that project's token in its
   `project.env`. Running it again with another repository adds a project. The instance secrets are kept.
4. Runs, check logs, bisect and integration logs, main-branch health logs, role test runs and retros go in the
   project's folder (`RunRequest.projectSlug`). Codex sessions stay shared in `<home>/codex/sessions`.
5. A project cloned before this keeps `<home>/workspaces/<slug>`: git worktrees record absolute paths, so moving the
   folder would break them. Earlier run files stay where they are, and the database keeps their paths.

## Considered

- **Project folders anywhere on disk, registered with a command.** This is more flexible, but the instance would
  depend on folders it does not own, and moving or deleting one would break a running factory. The operator chose
  folders inside the home. `--home .` keeps the whole tree in the folder the factory is started from.
- **One instance per project, each on its own ports.** This was rejected by the operator: one instance should serve
  every project.
