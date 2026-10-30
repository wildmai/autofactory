# 0041 — `factory uninstall` removes what the factory put on the machine

Status: accepted (2026-10-30). Adds to 0016 and 0024.

## Problem

Removing the factory meant knowing that a systemd unit, a detached Postgres and `~/.factory` all exist, and in which
order to remove them. Deleting the folder first leaves the service to restart the factory, which creates it again.

## Decision

`factory uninstall` does these steps in order:

1. Removes the systemd unit (`factory service uninstall`), if it runs this home.
2. Refuses to go on if a factory answers `/health` on the configured port (or `--port`). A factory in a terminal is
   the operator's to stop, and it is still using the data.
3. Stops the embedded Postgres, which `pg_ctl` runs detached and may be left over from a crash.
4. Deletes the home folder.

**Confirmation.** Deleting lists what goes and asks, defaulting to no. Without a terminal it needs `--yes`.
`--keep-data` does steps 1 to 3 and asks nothing, because nothing is lost.

**Which folder.** `--home` and `FACTORY_HOME` are free text and the delete is recursive, so it refuses a folder that
holds the user's home folder, or one without `factory.env` (every start creates that file). Refusals come before any
change.

**Which service.** There is one unit per user, and it may run another home. It is removed only when its
`FACTORY_HOME` is this home; otherwise it stays, with a warning.

## Not changed

- **The npm package.** The command prints `npm uninstall -g autofactory` as the last step and does not run it: a
  package removing itself while it runs fails on Windows, and the CLI cannot tell which prefix or `npx` cache it came
  from.
- **An external database.** It may hold more than the factory's data, so it is not dropped. Deleting `factory.env` also
  deletes `FACTORY_SECRET_KEY`, without which the tokens stored there cannot be read, so the listing says so.
- **Things outside the machine or owned by the operator:** webhooks on GitHub or Linear, labels and comments, `claude`
  and `codex` logins and their session files, and a log file set outside the home with `--log-file`.
