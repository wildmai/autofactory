// FACTORY_HOME and its settings file, factory.env (docs/decisions/0016). The CLI never reads `.env` in the
// current directory or an ambient DATABASE_URL: those belong to whatever repository the operator is standing in.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export const ENV_FILE = 'factory.env';
/** Docs/decisions/0057: a project's folder, <home>/projects/<slug>/, holds these two files. */
export const PROJECT_FILE = 'factory.yaml';
export const PROJECT_ENV = 'project.env';
export const DEFAULT_PORT = 7300;
export const DEFAULT_PG_PORT = 7301;

export function resolveHome(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const raw = flag ?? env.FACTORY_HOME ?? join(homedir(), '.factory');
  return resolve(raw.replace(/^~(?=$|\/)/, homedir()));
}

/**
 * Docs/decisions/0128: whether `factory start` writes the roles' agent files to the operator's Claude config. `0`
 * turns them off and `1` on; unset, only the default home (~/.factory) writes them, so a second home (a test, a
 * second instance) does not overwrite the files of the one the operator uses.
 */
export function agentFilesOn(
  setting: string | undefined,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (setting === '0') return false;
  if (setting === '1') return true;
  return resolve(home) === resolveHome(undefined, { ...env, FACTORY_HOME: undefined });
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
# Console login is disabled by default. Set FACTORY_ADMIN_TOKEN to a nonempty token to enable it.
# FACTORY_ADMIN_TOKEN=
# Other settings: \`factory help\`.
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

export type ProjectFolder = { slug: string; dir: string; configFile: string; envFile: string };

/** A project's folder in the home, whether or not it exists yet (docs/decisions/0057). */
export function projectFolder(home: string, slug: string): ProjectFolder {
  const dir = join(home, 'projects', slug);
  return { slug, dir, configFile: join(dir, PROJECT_FILE), envFile: join(dir, PROJECT_ENV) };
}

/** Every project folder with a factory.yaml, by slug. */
export function projectFolders(home: string): ProjectFolder[] {
  const root = join(home, 'projects');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, PROJECT_FILE)))
    .map((d) => projectFolder(home, d.name))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** A project's tokens: its project.env, else the instance's factory.env (one gh login can serve every project). */
export function projectTokens(
  folder: ProjectFolder | null,
  settings: Record<string, string>,
): { github?: string; linear?: string } {
  const own = folder ? readEnvFile(folder.envFile) : {};
  return {
    github: own.FACTORY_GITHUB_TOKEN ?? settings.FACTORY_GITHUB_TOKEN,
    linear: own.FACTORY_LINEAR_TOKEN ?? settings.FACTORY_LINEAR_TOKEN,
  };
}

/** Whether any project, or the instance, has a GitHub token (the doctor then checks gh's access). */
export function hasGithubToken(home: string, settings: Record<string, string>): boolean {
  return (
    Boolean(settings.FACTORY_GITHUB_TOKEN) || projectFolders(home).some((f) => projectTokens(f, {}).github)
  );
}

/**
 * A project folder's factory.yaml with its slug: the folder name. The file may leave the slug out; a different one is
 * refused, since the project's checkouts and runs would then go to another folder.
 */
export function withFolderSlug(text: string, slug: string): string {
  const doc = (parseYaml(text) ?? {}) as { project?: { slug?: unknown } };
  const given = doc.project?.slug;
  if (given === slug) return text;
  if (given !== undefined)
    throw new Error(`its project.slug is "${String(given)}", but the folder is "${slug}"`);
  return stringifyYaml({ ...doc, project: { ...(doc.project ?? {}), slug } });
}
