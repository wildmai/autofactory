// FACTORY_HOME and its settings file, factory.env (docs/decisions/0016). The CLI never reads `.env` in the
// current directory or an ambient DATABASE_URL: those belong to whatever repository the operator is standing in.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

export const ENV_FILE = 'factory.env';
export const DEFAULT_PORT = 7300;
export const DEFAULT_PG_PORT = 7301;

export function resolveHome(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const raw = flag ?? env.FACTORY_HOME ?? join(homedir(), '.factory');
  return resolve(raw.replace(/^~(?=$|\/)/, homedir()));
}

export function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  return parseEnv(readFileSync(file, 'utf8')) as Record<string, string>;
}

/** Sets keys in an env file, keeping comments and other lines; the file is only readable by its owner. */
export function writeEnvValues(file: string, values: Record<string, string | null>): void {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (value === null) {
      if (i >= 0) lines.splice(i, 1);
      continue;
    }
    const line = `${key}=${quote(value)}`;
    if (i >= 0) lines[i] = line;
    else lines.push(line);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function quote(v: string): string {
  return /^[\w@%+=:,./-]*$/.test(v) ? v : JSON.stringify(v);
}

const HEADER = `# Software Factory settings, written by \`factory init\` / \`factory start\`.
# FACTORY_SECRET_KEY encrypts the tracker tokens stored in the database: back this file up and never change it.
# FACTORY_ADMIN_TOKEN signs in to the console. Other settings: \`factory help\`.
# FACTORY_DATABASE_URL=postgres://user:pass@host:5432/factory   (unset = embedded Postgres in this folder)
# JEV_API_KEY=
# FACTORY_POLL_SECONDS=300   (how often GitHub/Linear are checked for labelled issues without webhooks; min 30)
`;

/** Creates factory.env with generated secrets when missing; returns whether it was created. */
export function ensureEnvFile(home: string): { file: string; created: boolean } {
  const file = join(home, ENV_FILE);
  const existing = readEnvFile(file);
  const missing: Record<string, string> = {};
  if (!existing.FACTORY_SECRET_KEY) missing.FACTORY_SECRET_KEY = randomBytes(32).toString('base64');
  if (!existing.FACTORY_ADMIN_TOKEN) missing.FACTORY_ADMIN_TOKEN = randomBytes(24).toString('base64url');
  if (!existing.FACTORY_PG_PASSWORD) missing.FACTORY_PG_PASSWORD = randomBytes(18).toString('base64url');
  const created = !existsSync(file);
  if (created) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(file, HEADER, { mode: 0o600 });
  }
  if (Object.keys(missing).length) writeEnvValues(file, missing);
  return { file, created };
}

/** Variables the CLI takes from the process environment; everything else comes from factory.env. */
const PASSTHROUGH = /^(FACTORY_|JEV_API_KEY$|LOG_LEVEL$|ANTHROPIC_API_KEY$|CODEX_API_KEY$)/;

/** factory.env (and an extra --env-file), overridden by FACTORY_* and a few named process variables. */
export function loadSettings(
  home: string,
  opts: { envFile?: string; env?: NodeJS.ProcessEnv } = {},
): Record<string, string> {
  const env = opts.env ?? process.env;
  const fromProcess = Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => PASSTHROUGH.test(e[0]) && e[1] !== undefined),
  );
  return {
    ...readEnvFile(join(home, ENV_FILE)),
    ...(opts.envFile ? readEnvFile(resolve(opts.envFile)) : {}),
    ...fromProcess,
  };
}

/** The database the CLI uses: a flag, FACTORY_DATABASE_URL, or DATABASE_URL written in factory.env; else embedded. */
export function databaseUrlFrom(settings: Record<string, string>, flag?: string): string | null {
  return flag ?? settings.FACTORY_DATABASE_URL ?? settings.DATABASE_URL ?? null;
}
