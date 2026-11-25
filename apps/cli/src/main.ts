// The `factory` command (docs/decisions/0016); src/bin.ts runs it.
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { operatorClaudeDir, runDoctor } from '@factory/orchestrator/doctor';
import type { LogFormat } from '@factory/orchestrator/logger';
import { runBackup, runRestore } from './backup';
import { caddyCheck, gatewayFrom, publicUrlOf, runGateway } from './gateway';
import {
  DEFAULT_PORT,
  ENV_FILE,
  databaseUrlFrom,
  hasGithubToken,
  loadSettings,
  readEnvFile,
  resolveHome,
} from './home';
import { runInit, terminalAsk } from './init';
import { runLogs } from './logs';
import { findAssets } from './paths';
import { bold, formatChecks, printer } from './print';
import { runService } from './service';
import { runStart } from './start';
import { runUninstall } from './uninstall';

export const HELP = `${bold('factory')} — Software Factory: issues in, reviewed pull requests out.

Usage
  factory [start] [options]   Start the orchestrator and console (sets itself up on first run)
  factory init [options]      Set up ~/.factory interactively; with a repository, add a project (run again to add more)
  factory doctor              Check git, gh, claude, codex, docker and the database
  factory logs [-f]           Print (or follow) the log file
  factory token               Print the console admin token and sign-in link
  factory gateway <address>   HTTPS with Caddy for a domain or IP: the certificate is fetched and renewed by itself
  factory gateway [status|off]
  factory backup              Write a backup of the factory database to ~/.factory/backups (the newest 7 stay)
  factory restore <file>      Replace the factory database with a backup (with the factory stopped)
  factory service <action>    install | uninstall | status: run as a systemd user service that restarts itself
  factory uninstall [options] Remove the service, stop the built-in Postgres and delete ~/.factory
  factory version | help

Start options
  --port <n>            Console and API port (default ${DEFAULT_PORT})
  --host <addr>         Bind address (default 127.0.0.1; set FACTORY_PUBLIC_URL and TLS before exposing it)
  --config <file>       Import only this project file (default: every ~/.factory/projects/*/factory.yaml)
  --database-url <url>  Use this Postgres instead of the embedded one (also FACTORY_DATABASE_URL)
  --pg-port <n>         Embedded Postgres port (default 7301)
  --log-level <level>   fatal|error|warn|info|debug|trace (default info)
  --log-format <fmt>    pretty|json on stdout (default pretty on a terminal, json otherwise)
  --log-file <path>     JSON-lines log file (default ~/.factory/logs/factory.log; "none" to disable)
  --no-open             Do not open the browser

Init options
  --yes                 No questions; use flags and defaults
  --repo <owner/repo>   GitHub repository of the project to add
  --token <token>       Its GitHub token, kept in its project.env (default: your \`gh auth token\`)
  --label <name>        Trigger label (default factory)
  --branch <name>       Default branch (default main)
  --test <command>      Test command run on every change
  --jev-key <key>       Jev API key

Gateway options (docs/decisions/0070)
  <address>             A domain (Let's Encrypt), a public IP (Let's Encrypt short-lived IP certificate),
                        or a private IP (Caddy's own CA); \`factory start\` then runs Caddy on ports 80 and 443
  --email <address>     Contact for the certificate authority (optional)
  --internal            Use Caddy's own CA even for a public address
  --upstream <host:port> Caddy runs on another machine: print its Caddyfile, proxying to this factory there

Logs options
  -f, --follow          Keep printing new lines
  -n, --lines <n>       Lines to show first (default 100)
  --level <level>       Only this level and above
  --json                Raw JSON lines

Restore options
  --yes                 Do not ask before replacing the database

Uninstall options
  --yes                 Do not ask before deleting
  --keep-data           Remove the service and stop Postgres, but keep ~/.factory
  --port <n>            Port to check for a running factory, if it is not the one in ${ENV_FILE}

Common options
  --home <dir>          Settings and data folder (default ~/.factory, or FACTORY_HOME)
  --env-file <file>     Extra settings file, read after ~/.factory/${ENV_FILE}

One factory runs every project in its home. ~/.factory (or --home) holds
  ${ENV_FILE}                    the instance: secret key, admin token, port, database
  postgres/  logs/  backups/      the built-in database, logs, and its nightly backups (03:30)
  projects/<slug>/factory.yaml   a project's settings, applied again at start when the file changed
  projects/<slug>/project.env    its tokens (FACTORY_GITHUB_TOKEN, FACTORY_LINEAR_TOKEN; else ${ENV_FILE}'s)
  projects/<slug>/workspace/     its checkouts
  projects/<slug>/runs/          its runs: prompts, transcripts, check logs
The CLI reads FACTORY_* variables from the environment, never .env in the current folder or DATABASE_URL.
`;

const OPTIONS = {
  home: { type: 'string' },
  'env-file': { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  config: { type: 'string' },
  'database-url': { type: 'string' },
  'pg-port': { type: 'string' },
  'log-level': { type: 'string' },
  'log-format': { type: 'string' },
  'log-file': { type: 'string' },
  'no-open': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  'keep-data': { type: 'boolean' },
  repo: { type: 'string' },
  token: { type: 'string' },
  label: { type: 'string' },
  branch: { type: 'string' },
  test: { type: 'string' },
  'jev-key': { type: 'string' },
  follow: { type: 'boolean', short: 'f' },
  lines: { type: 'string', short: 'n' },
  level: { type: 'string' },
  json: { type: 'boolean' },
  email: { type: 'string' },
  internal: { type: 'boolean' },
  upstream: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

export type Parsed = { command: string; action?: string; values: ReturnType<typeof parse>['values'] };

function parse(argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
}

export function parseCli(argv: string[]): Parsed {
  const { values, positionals } = parse(argv);
  const max = ['service', 'restore', 'gateway'].includes(positionals[0] ?? '') ? 2 : 1;
  if (positionals.length > max) throw new Error(`Unexpected argument: ${positionals[max]}`);
  let command = positionals[0] ?? 'start';
  if (values.help) command = 'help';
  if (values.version) command = 'version';
  const known = [
    'start',
    'init',
    'doctor',
    'logs',
    'token',
    'backup',
    'restore',
    'service',
    'uninstall',
    'gateway',
    'version',
    'help',
  ];
  if (!known.includes(command)) throw new Error(`Unknown command "${command}". Run \`factory help\`.`);
  for (const k of ['log-level', 'level'] as const) {
    const v = values[k];
    if (v && !['fatal', 'error', 'warn', 'info', 'debug', 'trace'].includes(v))
      throw new Error(`--${k} must be fatal, error, warn, info, debug or trace`);
  }
  if (values['log-format'] && !['pretty', 'json'].includes(values['log-format']))
    throw new Error('--log-format must be pretty or json');
  for (const k of ['port', 'pg-port', 'lines'] as const)
    if (values[k] !== undefined && !/^\d+$/.test(values[k]!)) throw new Error(`--${k} must be a number`);
  if (command === 'service' && !positionals[1])
    throw new Error('`factory service` needs an action: install, uninstall or status.');
  if (command === 'restore' && !positionals[1])
    throw new Error('`factory restore` needs the backup file: factory restore ~/.factory/backups/<file>');
  return { command, action: positionals[1], values };
}

const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

export async function main(argv: string[]): Promise<number> {
  const { command, action, values: v } = parseCli(argv);
  const out = printer();
  const home = resolveHome(v.home);
  switch (command) {
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case 'version':
      process.stdout.write(`${findAssets().version}\n`);
      return 0;
    case 'doctor': {
      const settings = loadSettings(home, { envFile: v['env-file'] });
      const db = databaseUrlFrom(settings, v['database-url']);
      const checks = await runDoctor({
        databaseUrl: db,
        embeddedPostgres: !db,
        github: hasGithubToken(home, settings),
        claudeMd: join(operatorClaudeDir(), 'CLAUDE.md'),
      });
      const gateway = gatewayFrom(settings);
      if (gateway) checks.push(await caddyCheck(gateway));
      for (const line of formatChecks(checks, true)) process.stdout.write(`${line}\n`);
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    }
    case 'logs': {
      const settings = loadSettings(home, { envFile: v['env-file'] });
      const ac = new AbortController();
      process.once('SIGINT', () => ac.abort());
      await runLogs({
        file: v['log-file'] ?? settings.FACTORY_LOG_FILE ?? join(home, 'logs', 'factory.log'),
        follow: v.follow,
        lines: num(v.lines),
        json: v.json,
        level: v.level,
        signal: ac.signal,
      });
      return 0;
    }
    case 'service':
      return runService(action!, { home, out });
    case 'backup':
      return runBackup({
        home,
        settings: loadSettings(home, { envFile: v['env-file'] }),
        databaseUrl: v['database-url'],
        pgPort: num(v['pg-port']),
        out,
      });
    case 'restore': {
      const ask = v.yes || !process.stdin.isTTY ? undefined : terminalAsk();
      try {
        return await runRestore({
          home,
          settings: loadSettings(home, { envFile: v['env-file'] }),
          databaseUrl: v['database-url'],
          pgPort: num(v['pg-port']),
          port: num(v.port),
          file: action!,
          yes: v.yes,
          ask,
          migrationsDir: findAssets().migrationsDir,
          out,
        });
      } finally {
        ask?.close();
      }
    }
    case 'uninstall': {
      const ask = v.yes || !process.stdin.isTTY ? undefined : terminalAsk();
      try {
        return await runUninstall({
          home,
          settings: loadSettings(home, { envFile: v['env-file'] }),
          yes: v.yes,
          keepData: v['keep-data'],
          port: num(v.port),
          databaseUrl: v['database-url'],
          ask,
          packaged: findAssets().packaged,
          out,
        });
      } finally {
        ask?.close();
      }
    }
    case 'token': {
      const settings = readEnvFile(join(home, ENV_FILE));
      const token = process.env.FACTORY_ADMIN_TOKEN ?? settings.FACTORY_ADMIN_TOKEN;
      if (!token) {
        process.stdout.write(
          `Console login is disabled. Set FACTORY_ADMIN_TOKEN in ${join(home, ENV_FILE)} to enable it.\n`,
        );
        return 0;
      }
      const bind = v.port ? `127.0.0.1:${v.port}` : (settings.FACTORY_BIND ?? `127.0.0.1:${DEFAULT_PORT}`);
      const gateway = gatewayFrom({ ...settings, ...process.env });
      const publicUrl =
        process.env.FACTORY_PUBLIC_URL ??
        settings.FACTORY_PUBLIC_URL ??
        (gateway ? publicUrlOf(gateway) : null);
      process.stdout.write(
        `${token}\n${publicUrl ? `${publicUrl}/#token=${encodeURIComponent(token)}\n` : ''}http://${bind.replace(/^0\.0\.0\.0/, '127.0.0.1')}/#token=${encodeURIComponent(token)}\n`,
      );
      return 0;
    }
    case 'gateway':
      return runGateway({
        home,
        action,
        email: v.email,
        internal: v.internal,
        upstream: v.upstream,
        out,
      });
    case 'init': {
      const ask = v.yes || !process.stdin.isTTY ? undefined : terminalAsk();
      try {
        await runInit({
          home: v.home,
          yes: v.yes,
          repo: v.repo,
          token: v.token,
          label: v.label,
          branch: v.branch,
          testCommand: v.test,
          databaseUrl: v['database-url'],
          port: num(v.port),
          jevKey: v['jev-key'],
          ask,
          out,
        });
        const start = ask ? /^y(es)?$/i.test(await ask('Start the factory now? [Y/n]', 'y')) : false;
        ask?.close();
        if (!start) {
          out.note('Done. Run `factory` to start.');
          return 0;
        }
      } catch (err) {
        ask?.close();
        throw err;
      }
      await runStart({ home: v.home, envFile: v['env-file'], open: !v['no-open'], out });
      return -1;
    }
    default:
      await runStart({
        home: v.home,
        envFile: v['env-file'],
        host: v.host,
        port: num(v.port),
        pgPort: num(v['pg-port']),
        databaseUrl: v['database-url'],
        config: v.config,
        logLevel: v['log-level'],
        logFormat: v['log-format'] as LogFormat | undefined,
        logFile: v['log-file'],
        open: !v['no-open'],
        out,
      });
      return -1; // keeps running until a signal
  }
}
