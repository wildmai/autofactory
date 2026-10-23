// Out-of-the-box use (docs/decisions/0010): the CLIs run with the operator's own login and configuration —
// ~/.claude (settings.json, credentials) and ~/.claude.json for Claude Code, ~/.codex (config.toml, auth.json) for
// Codex — so no model API key has to be configured for the factory. Only the factory's safety settings are layered on.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

type Env = Record<string, string | undefined>;

export function operatorCodexHome(env: Env = process.env): string {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export function operatorClaudeDir(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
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
]);
const PASS_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'OPENAI_', 'AZURE_OPENAI_', 'CODEX_'];
/** Set per run by the adapters; the operator's value must not leak through. */
const NEVER = new Set(['CODEX_HOME']);

export function passthroughEnv(source: Env = process.env, extraNames: string[] = []): Record<string, string> {
  const extra = new Set(extraNames);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || NEVER.has(k)) continue;
    if (PASS_NAMES.has(k) || extra.has(k) || PASS_PREFIXES.some((p) => k.startsWith(p))) out[k] = v;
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
