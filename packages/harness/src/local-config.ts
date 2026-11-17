// Out-of-the-box use (docs/decisions/0010): the CLIs run with the operator's own login and configuration —
// ~/.claude (settings.json, credentials) and ~/.claude.json for Claude Code, ~/.codex (config.toml, auth.json) for
// Codex — so no model API key has to be configured for the factory. Only the factory's safety settings are layered on.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { GH_LOGIN_VARS } from './gh-broker';

type Env = Record<string, string | undefined>;

export function operatorCodexHome(env: Env = process.env): string {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export function operatorClaudeDir(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

/**
 * The Claude Code settings files a run reads besides the factory's own (docs/decisions/0038): the operator's,
 * the managed (admin) ones, and the repository's. Their deny rules, and their ask rules in a `-p` run, refuse a
 * tool call whatever the role allows.
 */
export function claudeSettingsFiles(
  repoDir: string | null,
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
): string[] {
  const managed =
    platform === 'win32'
      ? [
          join(env.ProgramData ?? 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json'),
          join(env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json'),
        ]
      : platform === 'darwin'
        ? ['/Library/Application Support/ClaudeCode/managed-settings.json']
        : ['/etc/claude-code/managed-settings.json'];
  const repo = repoDir
    ? [join(repoDir, '.claude', 'settings.json'), join(repoDir, '.claude', 'settings.local.json')]
    : [];
  return [join(operatorClaudeDir(env), 'settings.json'), ...managed, ...repo];
}

export type SettingsRule = { file: string; kind: 'deny' | 'ask'; rule: string };

/** The deny and ask rules in those files. A missing or unreadable file has none. */
export function claudeSettingsRules(files: string[]): SettingsRule[] {
  const out: SettingsRule[] = [];
  for (const file of files) {
    let perms: { deny?: unknown; ask?: unknown } | undefined;
    try {
      perms = (JSON.parse(readFileSync(file, 'utf8')) as { permissions?: typeof perms }).permissions;
    } catch {
      continue;
    }
    for (const kind of ['deny', 'ask'] as const) {
      const rules = perms?.[kind];
      if (Array.isArray(rules))
        for (const rule of rules) if (typeof rule === 'string') out.push({ file, kind, rule });
    }
  }
  return out;
}

/** Claude Code keeps account and onboarding state in ~/.claude.json, or inside CLAUDE_CONFIG_DIR when set. */
export function operatorClaudeJson(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR
    ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    : join(homedir(), '.claude.json');
}

/** The operator's Codex config.toml as a table, or {} when there is none. A broken file is an error, not a reset. */
export function readCodexConfig(codexHome: string): Record<string, unknown> {
  const file = join(codexHome, 'config.toml');
  if (!existsSync(file)) return {};
  try {
    return parseToml(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}`);
  }
}

/** Environment variables a Codex config names for provider keys (`model_providers.<id>.env_key`). */
export function codexEnvKeys(config: Record<string, unknown>): string[] {
  const providers = (config.model_providers ?? {}) as Record<string, { env_key?: unknown }>;
  return Object.values(providers)
    .map((p) => p?.env_key)
    .filter((k): k is string => typeof k === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(k));
}

/**
 * What the CLIs may see of the orchestrator's environment: process basics, model-provider settings (so a login,
 * gateway or proxy configured in the shell keeps working), and names a local config refers to. Never the
 * factory's own secrets (FACTORY_*, DATABASE_URL, JEV_*, tracker tokens): they match none of these.
 */
const PASS_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SHELL',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER',
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'CLOUD_ML_REGION',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_APPLICATION_CREDENTIALS',
  // Docs/decisions/0081: no GitHub login reaches an agent (GH_TOKEN, GH_CONFIG_DIR); `gh` goes through the broker.
  'GH_HOST',
]);
// Windows basics (docs/decisions/0032): without them a CLI finds no home, config or temp folder, and without
// SystemRoot the network stack cannot start.
for (const name of [
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'USERPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'TEMP',
  'TMP',
  'COMPUTERNAME',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
])
  PASS_NAMES.add(name);
const PASS_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'OPENAI_', 'AZURE_OPENAI_', 'CODEX_'];
/** Set per run by the adapters; the operator's value must not leak through. */
const NEVER = new Set(['CODEX_HOME']);

// Windows names are case-insensitive, and process.env spells PATH as "Path" there.
const folder = (platform: NodeJS.Platform) =>
  platform === 'win32' ? (k: string) => k.toUpperCase() : (k: string) => k;

/** The factory's own settings and secrets: never passed to an agent, even when a project names them. */
export function isFactorySecretName(name: string): boolean {
  return /^(FACTORY_|JEV_)/i.test(name) || /^DATABASE_URL$/i.test(name) || /^TEST_DATABASE_URL$/i.test(name);
}

/**
 * The operator's variables a project names for its agents (`harnesses.env_passthrough`, docs/decisions/0035), as
 * the host spells them. Factory secrets are dropped whatever the configuration says.
 */
export function namedEnv(
  names: string[],
  source: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const fold = folder(platform);
  // Docs/decisions/0081: a GitHub login is dropped too (the run's environment drops it again); gh reads go through
  // the broker. A project that still lists GH_TOKEN loads as before; the name is ignored.
  const ghLogin = new Set(GH_LOGIN_VARS.map((n) => n.toUpperCase()));
  const wanted = new Set(
    names.filter((n) => !isFactorySecretName(n) && !ghLogin.has(n.toUpperCase())).map(fold),
  );
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source))
    if (v !== undefined && wanted.has(fold(k)) && !isFactorySecretName(k)) out[k] = v;
  return out;
}

export function passthroughEnv(
  source: Env = process.env,
  extraNames: string[] = [],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const fold = folder(platform);
  const names = new Set([...PASS_NAMES, ...extraNames].map(fold));
  const never = new Set([...NEVER].map(fold));
  const prefixes = PASS_PREFIXES.map(fold);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    const key = fold(k);
    if (v === undefined || never.has(key)) continue;
    if (names.has(key) || prefixes.some((p) => key.startsWith(p))) out[k] = v;
  }
  return out;
}

// Portable copies for container runs ---------------------------------------------------------------------------

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Copies a login file into the run (mode 600) and remembers its hash, so a token refreshed inside can go back. */
export function copyLogin(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  copyFileSync(from, to);
  chmodSync(to, 0o600);
  writeFileSync(`${to}.sha256`, sha(to), { mode: 0o600 });
}

/**
 * Writes a login the CLI refreshed during the run back to the operator's file. OAuth refresh tokens rotate, so
 * dropping the refreshed copy would sign the operator out. Only written when the run's copy changed and the
 * operator's file still holds what was copied (a newer login on the host wins).
 */
export function writeBackLogin(copy: string, original: string): boolean {
  const mark = `${copy}.sha256`;
  if (!existsSync(copy) || !existsSync(mark) || !existsSync(original)) return false;
  const copied = readFileSync(mark, 'utf8');
  if (sha(copy) === copied || sha(original) !== copied) return false;
  copyFileSync(copy, original);
  chmodSync(original, 0o600);
  return true;
}
