// `factory start`: first-run setup, doctor, Postgres, the orchestrator in --mode=all, an optional project file,
// then a sign-in link (docs/decisions/0016).
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { type App, createApp } from '@factory/orchestrator/app';
import { type EnvCheck, operatorClaudeDir, runDoctor } from '@factory/orchestrator/doctor';
import { loadEnv } from '@factory/orchestrator/env';
import { type LogFormat, guardProcess } from '@factory/orchestrator/logger';
import { type ImportResult, importProject } from '@factory/orchestrator/projects';
import { scheduleBackups } from './backup';
import { type Gateway, caddyCheck, gatewayFrom, publicUrlOf, startGateway } from './gateway';
import {
  DEFAULT_PG_PORT,
  DEFAULT_PORT,
  ENV_FILE,
  agentFilesOn,
  databaseUrlFrom,
  ensureEnvFile,
  hasGithubToken,
  loadSettings,
  projectFolders,
  projectTokens,
  resolveHome,
  withFolderSlug,
} from './home';
import { type Assets, findAssets } from './paths';
import { type EmbeddedPostgres, startEmbeddedPostgres } from './postgres';
import { type Printer, formatChecks, printer } from './print';

export type StartOptions = {
  home?: string;
  envFile?: string;
  host?: string;
  port?: number;
  pgPort?: number;
  databaseUrl?: string;
  config?: string;
  logLevel?: string;
  logFormat?: LogFormat;
  /** A path, or 'none' for no log file. */
  logFile?: string;
  open?: boolean;
  env?: NodeJS.ProcessEnv;
  assets?: Assets;
  out?: Printer;
  /** Keep running after a stray error instead of exiting (docs/decisions/0034); `factory start` sets it. */
  guard?: boolean;
};

export type RunningFactory = {
  app: App;
  url: string;
  signInUrl: string;
  home: string;
  database: { embedded: boolean; url: string };
  logFile: string | null;
  /** Docs/decisions/0070: the HTTPS address Caddy serves the factory at, or FACTORY_PUBLIC_URL; null when local. */
  publicUrl: string | null;
  gateway: Gateway | null;
  /** The projects imported from project files at start (docs/decisions/0057). */
  projects: ImportResult[];
  checks: EnvCheck[];
  stop(): Promise<void>;
};

const MAX_LOG_BYTES = 20 * 1024 * 1024;

export async function startFactory(o: StartOptions = {}): Promise<RunningFactory> {
  const out = o.out ?? printer();
  const assets = o.assets ?? findAssets();
  const env = o.env ?? process.env;
  const home = resolveHome(o.home, env);
  const { file: envFile, created } = ensureEnvFile(home);
  if (created)
    out.note(`Created ${envFile} with new secrets. Back it up: it holds the key to your stored tokens.`);
  const settings = loadSettings(home, { envFile: o.envFile, env });

  const host = o.host ?? splitBind(settings.FACTORY_BIND)?.host ?? '127.0.0.1';
  const port = o.port ?? splitBind(settings.FACTORY_BIND)?.port ?? DEFAULT_PORT;
  const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  await assertPortFree(host, port, base);
  // Docs/decisions/0070: Caddy in front for HTTPS; the factory stays on its local address behind it.
  const gatewayConfig = gatewayFrom(settings);
  const publicUrl = settings.FACTORY_PUBLIC_URL ?? (gatewayConfig ? publicUrlOf(gatewayConfig) : null);
  // Section 13.3: beyond localhost, the console and webhooks need FACTORY_PUBLIC_URL and TLS in front.
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !publicUrl)
    out.warn(
      `Listening on ${host} without FACTORY_PUBLIC_URL: put TLS in front and set it before exposing the console.`,
    );

  const externalDb = databaseUrlFrom(settings, o.databaseUrl);
  const checks = await runDoctor({
    databaseUrl: externalDb,
    embeddedPostgres: !externalDb,
    github: hasGithubToken(home, settings),
    claudeMd: join(operatorClaudeDir(env), 'CLAUDE.md'),
  });
  if (gatewayConfig) checks.push(await caddyCheck(gatewayConfig));
  out.checks(formatChecks(checks));
  const fatal = checks.filter((c) => c.status === 'fail' && (c.id === 'node' || c.id === 'postgres'));
  if (fatal.length) throw new Error(`Cannot start: ${fatal.map((c) => `${c.label}: ${c.fix}`).join(' ')}`);

  let pg: EmbeddedPostgres | null = null;
  let databaseUrl = externalDb;
  let pgOptions: Parameters<typeof startEmbeddedPostgres>[0] | null = null;
  if (!databaseUrl) {
    const pgPort = o.pgPort ?? (Number(settings.FACTORY_PG_PORT) || DEFAULT_PG_PORT);
    out.step(`Starting embedded Postgres on 127.0.0.1:${pgPort}…`);
    pgOptions = {
      dataDir: join(home, 'postgres'),
      port: pgPort,
      password: settings.FACTORY_PG_PASSWORD!,
      logFile: join(home, 'logs', 'postgres.log'),
    };
    pg = await startEmbeddedPostgres(pgOptions);
    databaseUrl = pg.url;
  }

  const logFile =
    o.logFile === 'none'
      ? null
      : resolve(o.logFile ?? settings.FACTORY_LOG_FILE ?? join(home, 'logs', 'factory.log'));
  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
    rotate(logFile);
  }
  const logFormat: LogFormat =
    o.logFormat ??
    (settings.FACTORY_LOG_FORMAT as LogFormat | undefined) ??
    (process.stdout.isTTY ? 'pretty' : 'json');

  const appEnv = loadEnv({
    ...settings,
    DATABASE_URL: databaseUrl,
    FACTORY_HOME: home,
    FACTORY_BIND: `${host}:${port}`,
    ...(publicUrl ? { FACTORY_PUBLIC_URL: publicUrl } : {}),
    FACTORY_CONSOLE_DIR: settings.FACTORY_CONSOLE_DIR ?? assets.consoleDir,
    FACTORY_CONFIG_DIR: settings.FACTORY_CONFIG_DIR ?? assets.configDir,
    LOG_LEVEL: o.logLevel ?? settings.LOG_LEVEL ?? 'info',
    FACTORY_LOG_FORMAT: logFormat,
    ...(logFile ? { FACTORY_LOG_FILE: logFile } : { FACTORY_LOG_FILE: undefined }),
  });

  let app: App;
  try {
    app = await createApp(appEnv, {
      migrationsFolder: assets.migrationsDir,
      version: assets.version,
      // Docs/decisions/0072: each role as an agent file in the operator's Claude config, unless turned off; 0128: only
      // the default home writes them unless FACTORY_CLAUDE_AGENT_FILES=1, so a second home does not overwrite them.
      claudeAgentsDir: agentFilesOn(settings.FACTORY_CLAUDE_AGENT_FILES, home, env)
        ? join(operatorClaudeDir(env), 'agents')
        : null,
      // Docs/decisions/0059: the embedded Postgres is this process's to bring back; it starts it again when it stops
      // answering (a server already running is left alone). An external database is its operator's.
      watchdog: pgOptions
        ? {
            healDatabase: async () => {
              pg = await startEmbeddedPostgres(pgOptions!);
            },
          }
        : {},
    });
    if (o.guard) guardProcess(app.ctx.logger);
    await app.start('all');
  } catch (err) {
    await pg?.stop().catch(() => {});
    throw err;
  }

  // Docs/decisions/0057: --config imports that one file; otherwise every projects/<slug>/factory.yaml, with its
  // project.env tokens, and a factory.yaml left in the home by an earlier version.
  const projects: ImportResult[] = [];
  const files: Array<{ file: string; slug?: string; tokens: { github?: string; linear?: string } }> = [];
  if (o.config) {
    const file = resolve(o.config);
    if (existsSync(file)) files.push({ file, tokens: projectTokens(null, settings) });
    else out.warn(`Project file ${file} not found; skipped.`);
  } else {
    const legacy = join(home, 'factory.yaml');
    if (existsSync(legacy)) files.push({ file: legacy, tokens: projectTokens(null, settings) });
    for (const folder of projectFolders(home))
      files.push({ file: folder.configFile, slug: folder.slug, tokens: projectTokens(folder, settings) });
  }
  for (const { file, slug, tokens } of files) {
    try {
      const raw = readFileSync(file, 'utf8');
      projects.push(
        await importProject(app.ctx, {
          text: slug ? withFolderSlug(raw, slug) : raw,
          source: file,
          tokens,
        }),
      );
    } catch (err) {
      out.warn(`Project file ${file} not imported: ${(err as Error).message}`);
    }
  }

  let gateway: Gateway | null = null;
  if (gatewayConfig) {
    const address = app.server?.server.address();
    const actualPort = address && typeof address === 'object' ? address.port : port;
    const local = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    out.step(`Starting Caddy for ${publicUrlOf(gatewayConfig)}…`);
    gateway = await startGateway({
      home,
      config: gatewayConfig,
      upstream: `${local.includes(':') ? `[${local}]` : local}:${actualPort}`,
      out,
    });
  }

  const signInUrl = appEnv.FACTORY_ADMIN_TOKEN
    ? `${base}/#token=${encodeURIComponent(appEnv.FACTORY_ADMIN_TOKEN)}`
    : base;
  // Docs/decisions/0060: the embedded database is this factory's alone, so it keeps a nightly backup of it.
  const stopBackups = pgOptions ? scheduleBackups(app.ctx.database.pool, home, app.ctx.logger) : () => {};
  let stopped = false;
  return {
    app,
    url: base,
    signInUrl,
    home,
    database: { embedded: pg !== null, url: databaseUrl },
    logFile,
    publicUrl,
    gateway,
    projects,
    checks,
    async stop() {
      if (stopped) return;
      stopped = true;
      stopBackups();
      await gateway?.stop();
      await app.stop();
      await pg?.stop();
    },
  };
}

/** `factory start` in the foreground: prints the banner, opens the browser and stops cleanly on Ctrl+C. */
export async function runStart(o: StartOptions): Promise<void> {
  const out = o.out ?? printer();
  const f = await startFactory({ ...o, out, guard: true });
  out.banner(f, { envFile: join(f.home, ENV_FILE) });
  if (o.open !== false) openBrowser(f.signInUrl);
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    out.step(`${signal}: stopping…`);
    try {
      await f.stop();
      process.exit(0);
    } catch (err) {
      out.warn(String(err));
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

export function splitBind(bind: string | undefined): { host: string; port: number } | null {
  if (!bind) return null;
  const i = bind.lastIndexOf(':');
  return i < 0
    ? { host: '127.0.0.1', port: Number(bind) }
    : { host: bind.slice(0, i), port: Number(bind.slice(i + 1)) };
}

async function assertPortFree(host: string, port: number, base: string): Promise<void> {
  if (port === 0) return;
  const free = await new Promise<boolean>((done) => {
    const s = createServer();
    s.once('error', () => done(false));
    s.listen(port, host, () => s.close(() => done(true)));
  });
  if (free) return;
  const running = await fetch(`${base}/health`)
    .then((r) => r.ok)
    .catch(() => false);
  throw new Error(
    running
      ? `The factory is already running at ${base} (\`factory token\` prints the sign-in link).`
      : `Port ${port} on ${host} is in use; pass --port to use another one.`,
  );
}

function rotate(file: string): void {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // No log file yet.
  }
}

export function openBrowser(url: string): void {
  const p = process.platform;
  if (p === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  const [cmd, args] =
    p === 'darwin'
      ? ['open', [url]]
      : p === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  import('node:child_process')
    .then(({ spawn }) => {
      const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    })
    .catch(() => {});
}
