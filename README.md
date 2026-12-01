# Software Factory

Turns labelled GitHub or Linear issues into reviewed pull requests. It triages each issue, plans it, runs Claude
Code and Codex agents in git worktrees, checks their work in PDCA cycles, and opens a pull request for a person to
approve. The spec is [plan.md](plan.md); deviations from it are in [docs/decisions](docs/decisions).

The project's long-term vision, mission and guiding principles are in [mission.md](mission.md).

## Run it

```sh
npm install -g autofactory   # or: npx autofactory
factory                      # sets itself up, starts Postgres, opens the setup wizard
```

Or in one step: [scripts/install.sh](scripts/install.sh) checks the machine, installs the package, configures
the first project and starts it:

```sh
bash scripts/install.sh                                     # asks for the repository, token, label, test command
bash scripts/install.sh --yes --repo acme/shop --test "npm test" --background
bash scripts/install.sh --repo acme/shop --https auto       # + HTTPS on this machine's public IP (Caddy)
curl -fsSL <where you host install.sh> | bash -s -- --repo acme/shop   # same, piped
```

`bash scripts/install.sh --help` lists every option. The GitHub token defaults to your `gh auth token`, or set
`AUTOFACTORY_TOKEN`.

[apps/cli/README.md](apps/cli/README.md) is the user guide: requirements, `factory init`, project files,
commands, logs and settings.

## Develop

```sh
pnpm install
docker compose up -d          # Postgres on 5432 (or a local Postgres 16, docs/decisions/0002)
cp .env.example .env          # fill FACTORY_SECRET_KEY; optionally set FACTORY_ADMIN_TOKEN for login
pnpm dev                      # orchestrator :7300, console :7310 (Vite)
pnpm factory                  # or: the CLI from source, with its own ~/.factory and embedded Postgres
```

Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm e2e:fake`, `pnpm e2e:console`.

## Package

```sh
pnpm pack:npm                 # dist/npm/autofactory-<version>.tgz (bundle + config, migrations, console)
pnpm e2e:package              # installs that tarball with npm and runs the installed `factory`
npm publish dist/npm/autofactory-<version>.tgz   # bump apps/cli/package.json "version" first
```

See [docs/decisions/0016](docs/decisions/0016-cli-and-npm-package.md).

## License

[Apache-2.0](LICENSE).
