# autofactory

Software Factory turns labelled GitHub or Linear issues into reviewed pull requests. It triages each issue, plans
the work, runs Claude Code and Codex agents in git worktrees, checks their changes, and opens a pull request for
you to approve. Everything runs on your machine with your own `claude` / `codex` logins.

## Quick start

```sh
npm install -g autofactory     # or: npx autofactory
factory
```

On its first run, `factory`:

1. creates `~/.factory/factory.env` with new secrets,
2. starts a built-in PostgreSQL 16 in `~/.factory/postgres`,
3. starts the orchestrator and web console on http://127.0.0.1:7300,
4. opens the console in your browser. The setup wizard checks your machine, connects a repository and its
   tracker, and verifies access.

Then add the `factory` label to an issue. The console's Monitor shows the work, and the factory comments on the
issue as it goes.

## Requirements

| Tool | Needed for |
| --- | --- |
| Node.js 22+ | the factory itself |
| git | every task runs in a git worktree |
| [GitHub CLI](https://cli.github.com) (`gh`) | GitHub repositories |
| [Claude Code](https://www.npmjs.com/package/@anthropic-ai/claude-code) and/or [Codex](https://www.npmjs.com/package/@openai/codex) | the agents (signed in once with `claude` / `codex login`) |
| Docker | optional: running workers in containers |

`factory doctor` checks all of these.

## Set up without the browser

```sh
factory init                     # asks a few questions
factory init --yes --repo acme/shop --label factory --test "npm test"
factory                          # starts and imports ~/.factory/factory.yaml
```

`init` writes `~/.factory/factory.yaml`, the project's settings. Section 16 of the spec lists every field, and
`factory.example.yaml` in the repository is a full example. The GitHub token goes in `factory.env` as
`FACTORY_GITHUB_TOKEN`; by default it is your `gh auth token`. Each time `factory` starts it applies the file
again, if it changed, and binds the tracker when the project has no binding yet. `factory --config path.yaml`
uses another file. Use `FACTORY_LINEAR_TOKEN` for Linear.

## Commands

| Command | What it does |
| --- | --- |
| `factory` / `factory start` | Start everything (sets up on the first run) |
| `factory init` | Interactive setup, with an optional first project |
| `factory doctor` | Check git, gh, claude, codex, docker and the database |
| `factory logs [-f] [--level warn] [--json]` | Print or follow the log file |
| `factory token` | Print the admin token and sign-in link |
| `factory gateway <domain or IP> [--email e] [--internal]` | HTTPS with Caddy, certificate fetched and renewed by itself (below) |
| `factory gateway [status\|off]` | Show or turn off the HTTPS gateway |
| `factory uninstall [--yes] [--keep-data]` | Remove the service, stop the built-in Postgres and delete `~/.factory` |
| `factory help` | All options |

Useful `start` options: `--port`, `--host`, `--config`, `--database-url`, `--log-level`,
`--log-format pretty|json`, `--log-file <path|none>`, `--no-open`.

## HTTPS

`factory gateway <address>` puts [Caddy](https://caddyserver.com) in front of the factory. `factory start` (and the
service) then runs Caddy on ports 80 and 443 beside the factory, which stays on `127.0.0.1`. Caddy gets the
certificate and renews it by itself:

| Address | Certificate |
| --- | --- |
| A domain (`factory.example.com`) | Let's Encrypt. Point its DNS at this machine. |
| A public IP (`54.12.3.4`), no domain | Let's Encrypt's short-lived IP certificate (about 6 days, renewed automatically). Needs Caddy 2.10 or newer. |
| A private IP (`192.168.1.20`), or `--internal` | Caddy's own CA. Browsers trust it once its root (`~/.factory/gateway/data/caddy/pki/authorities/local/root.crt`) is installed; GitHub cannot send webhooks to it. |

For Let's Encrypt, ports 80 and 443 must reach this machine from the internet (open them in the cloud firewall or
security group). On Linux, Caddy needs the right to open them as your user:
`sudo setcap cap_net_bind_service=+ep "$(command -v caddy)"`. The console is then at `https://<address>`, and the
webhook URL is `https://<address>/webhooks/github`. Caddy's log is `~/.factory/logs/caddy.log`.

`scripts/install.sh --https <domain|IP|auto>` does all of this in one go: it installs Caddy if missing (or too old),
allows the ports, and runs `factory gateway`. `auto` uses this machine's public IP.

Caddy on another machine (a gateway host): `factory gateway <address> --upstream <factory-host>:<port>` prints its
Caddyfile and sets `FACTORY_PUBLIC_URL`; start the factory with `--host` on an address only the gateway can reach.

## Logs

- **Terminal:** readable lines when stdout is a terminal, JSON lines otherwise (`--log-format`).
- **File:** JSON lines in `~/.factory/logs/factory.log`, rotated at 20 MB. Read it with `factory logs -f`.
- **Console:** the Logs page shows the last 2,000 lines live, with level and text filters and a download.

Each run's agent transcript is in the console's Run detail, and is also stored under `~/.factory/artifacts`.

## Agent instructions and skills

Default roles start with an empty skill list.
Users supply skill folders containing `SKILL.md` in their configured `skills/` library or the project's `.factory/skills/` directory.
Project skills override library skills with the same name.
Select the desired names in the role's `skills` list and publish that role version.
The example library is available for explicit selection; no example skill is attached automatically.
For a custom role and skill library, set `FACTORY_CONFIG_DIR` to the configuration directory containing `roles/`, `playbooks/` and `skills/`.
Published user role configurations survive upgrades.

The role prompt and selected skills guide how much planning the agent needs.
An agent can directly implement a bounded assignment or return a persistent execution plan when checkpoints help.
Direct execution retains scope, permissions, cost observations, checks and acceptance evidence.
Default prompts guide requirements with EARS, development with concise specs, and verification with explicit cases and observed results.
These instructions can be replaced in Agent roles.

Feature and bug playbooks supplied with new installations use `enforcement: recommended`.
Their role lists and ordering rules guide the coordinator, which can choose a sufficient execution and verification strategy for the goal.
Use `enforcement: required` to require that workflow; existing files without the field retain this required behavior.
This setting does not change approval, tool permissions, forbidden paths, configured checks or final verification.
Upgrades preserve existing playbook files; switch an existing project only after reviewing its workflow requirements.

## Settings

The CLI reads `~/.factory/factory.env` and `FACTORY_*` environment variables. It never reads `.env` in the
current folder or a `DATABASE_URL` meant for another app.

| Variable | Default |
| --- | --- |
| `FACTORY_HOME` | `~/.factory` |
| `FACTORY_DATABASE_URL` | unset: built-in Postgres on port 7301 (`FACTORY_PG_PORT`) |
| `FACTORY_BIND` | `127.0.0.1:7300` |
| `FACTORY_PUBLIC_URL` | unset, or `https://<address>` with a gateway. Set it, with TLS in front, to receive webhooks from GitHub or Linear; without it the factory polls every `FACTORY_POLL_SECONDS` |
| `FACTORY_GATEWAY_ADDRESS`, `FACTORY_GATEWAY_EMAIL`, `FACTORY_GATEWAY_TLS` | unset. Written by `factory gateway`: the domain or IP Caddy serves, the ACME contact, `internal` for Caddy's own CA |
| `FACTORY_CADDY_BIN` | `caddy` on the PATH |
| `FACTORY_POLL_SECONDS` | `300`: how often each GitHub or Linear binding is checked for labelled issues and new comments; at least `30` |
| `JEV_API_KEY` | unset: the supervisor agent makes the triage and acceptance judgments |
| `FACTORY_ADMIN_TOKEN` | unset or empty: no login required; set a nonempty token to enable console and API authentication |
| `LOG_LEVEL`, `FACTORY_LOG_FORMAT`, `FACTORY_LOG_FILE` | `info`, by terminal, `~/.factory/logs/factory.log` |
| `FACTORY_NOTIFY_WEBHOOK`, `FACTORY_SMTP_URL`, `FACTORY_NOTIFY_EMAIL` | notifications on escalation and approval |
| `FACTORY_FEISHU_CLI` | unset. A bot-only `lark-cli` wrapper: questions, escalations and approvals go to a Feishu group, and replies there answer them (docs/decisions/0054) |

`FACTORY_SECRET_KEY` in `factory.env` encrypts the tokens stored in the database. Back the file up, and never
change the key.

The built-in Postgres does not run as root. As root, set `FACTORY_DATABASE_URL` to a PostgreSQL 16 database.

## Uninstall

```sh
factory uninstall              # lists what goes and asks first
npm uninstall -g autofactory
```

This deletes `~/.factory`: settings and secrets, the built-in database, workspaces with any unpushed work, and logs.
Stop a factory running in a terminal first. `--keep-data` keeps the folder, and `--yes` skips the question. An external
database, webhooks on GitHub or Linear, and your `claude` and `codex` logins are left alone. The tokens in an external
database cannot be read without `FACTORY_SECRET_KEY`, so back that key up if you plan to use the database again.

## License

Apache-2.0

Cost settings are references for statistics and planning only.
Existing `budgets.daily_usd`, `budgets.per_work_item_usd` and role `budget.max_cost_usd` values never limit execution, including zero and legacy `unlimited` values.
`/factory budget <usd>` adjusts an issue's reference without starting or stopping work.
A retry does not require raising a reference.
Missing prices or receipts are shown as unknown or partial accounting and do not stop progress.
Invocation timeouts preserve work for recovery; user pauses, stops, permissions and required verification still apply.
Only escalations with proven internal cost provenance are automatically restored at startup.
For mixed causes or missing provenance, inspect the saved report and use retry or replan after resolving its concrete blocker.
