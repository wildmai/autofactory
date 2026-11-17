// Docs/decisions/0081: the gh broker. Agents hold no GitHub login; a local run's `gh` shim posts its argv here with the
// run's capability. Read-only commands run with the operator's login, in the run's own folder; anything that could
// write (or reveal the login) is refused with the reason.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isFactorySecretName } from '@factory/harness';
import type { GhBrokerGrant, GhBrokerLink } from '@factory/harness';
import type { Logger } from 'pino';

/** `gh <group> <command>` pairs that only read. */
const READS: Record<string, ReadonlySet<string>> = {
  repo: new Set(['view', 'list']),
  issue: new Set(['view', 'list', 'status']),
  pr: new Set(['view', 'list', 'diff', 'checks', 'status']),
  release: new Set(['view', 'list']),
  run: new Set(['view', 'list']),
  workflow: new Set(['view', 'list']),
  label: new Set(['list']),
  search: new Set(['repos', 'issues', 'prs', 'code', 'commits']),
  auth: new Set(['status']),
};
/** Flags that take a value, so the value is not read as a command word. */
const VALUED = new Set(['-R', '--repo', '--hostname', '-q', '--jq', '-t', '--template', '-L', '--limit']);
/** `gh api` flags that send a body (and make the request a POST). */
const BODY_FLAGS = new Set(['-f', '--raw-field', '-F', '--field', '--input']);

/** Why `gh <argv>` is refused, or null when it only reads. */
export function ghRefusal(argv: string[]): string | null {
  if (!argv.length || argv[0] === '--version' || argv[0] === 'version') return null;
  if (argv.some((a) => a === '--web' || a === '-w')) return 'opening a browser is not available to agents';
  // The command words, without flags and their values.
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      if (VALUED.has(a)) i++;
      continue;
    }
    words.push(a);
  }
  const [group = '', command = ''] = words;
  if (group === 'api') return apiRefusal(argv);
  const reads = READS[group];
  if (!reads) return `\`gh ${group}\` is not one of the read commands agents may run`;
  if (!reads.has(command)) return `\`gh ${group} ${command}\` could change GitHub; agents only read`;
  if (group === 'auth' && argv.some((a) => a === '--show-token' || a === '-t'))
    return 'the login is not shown to agents';
  return null;
}

/** A flag token as name and attached value: `--method=POST`, `-XPOST` and `-X` (value in the next token). */
function splitFlag(a: string): { name: string; value: string | null } {
  if (a.startsWith('--')) {
    const at = a.indexOf('=');
    return at < 0 ? { name: a, value: null } : { name: a.slice(0, at), value: a.slice(at + 1) };
  }
  return a.length > 2
    ? { name: a.slice(0, 2), value: a.slice(2).replace(/^=/, '') }
    : { name: a, value: null };
}

/** `gh api`: GET only, or a GraphQL query (not a mutation). */
function apiRefusal(argv: string[]): string | null {
  const rest = argv.slice(argv.indexOf('api') + 1);
  let method = 'GET';
  let body = false;
  let input = false;
  let endpoint: string | null = null;
  const fields: string[] = [];
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]!;
    if (!a.startsWith('-') || a === '-') {
      endpoint ??= a;
      continue;
    }
    const { name, value: attached } = splitFlag(a);
    const takes =
      name === '-X' ||
      name === '--method' ||
      BODY_FLAGS.has(name) ||
      VALUED.has(name) ||
      name === '-H' ||
      name === '--header';
    const value = attached ?? (takes ? (rest[++j] ?? '') : null);
    if (name === '-X' || name === '--method') method = (value ?? '').toUpperCase();
    else if (BODY_FLAGS.has(name)) {
      body = true;
      if (name === '--input') input = true;
      fields.push(value ?? '');
    } else if (name === '-H' || name === '--header') return 'agents may not set request headers';
  }
  if (endpoint === 'graphql') {
    if (method !== 'GET' && method !== 'POST') return `\`${method}\` is not a GraphQL query`;
    if (input) return 'agents send GraphQL queries as fields, not files';
    if (fields.some((f) => /\bmutation\b/i.test(f)))
      return 'GraphQL mutations change GitHub; agents only read';
    return null;
  }
  if (method !== 'GET') return `\`gh api -X ${method}\` changes GitHub; agents only read`;
  if (body) return 'fields make `gh api` a POST; agents only read';
  return null;
}

export type GhResult = { stdout: string; stderr: string; code: number };
const MAX_OUTPUT = 4_000_000;

/** Capabilities of live runs and the calls they make. One per orchestrator. */
export class GhBroker implements GhBrokerLink {
  private readonly runs = new Map<string, { runId: string; cwd: string }>();
  private readonly byRun = new Map<string, string>();

  constructor(
    private readonly o: {
      /** Where the broker listens; null while the HTTP server is not running (worker mode). */
      url: () => string | null;
      ghBin?: string;
      logger: Logger;
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  open(runId: string, cwd: string): GhBrokerGrant | null {
    const url = this.o.url();
    if (!url) return null;
    const token = randomBytes(24).toString('base64url');
    this.runs.set(token, { runId, cwd });
    this.byRun.set(runId, token);
    return { url, token };
  }

  close(runId: string): void {
    const token = this.byRun.get(runId);
    if (token) this.runs.delete(token);
    this.byRun.delete(runId);
  }

  /** The operator's environment for `gh`: everything but the factory's own settings and secrets. */
  private env(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.o.env ?? process.env))
      if (v !== undefined && !isFactorySecretName(k)) out[k] = v;
    return { ...out, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  }

  /** Runs `gh <argv>` for the run that holds `token`; null when the capability is unknown or closed. */
  async call(token: string, argv: unknown): Promise<GhResult | null> {
    const run = this.runs.get(token);
    if (!run) return null;
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string'))
      return { stdout: '', stderr: 'gh: bad request\n', code: 2 };
    const refused = ghRefusal(argv);
    const log = this.o.logger.child({ run: run.runId, gh: argv.slice(0, 6).join(' ').slice(0, 200) });
    if (refused) {
      log.info({ refused }, 'gh call refused');
      return { stdout: '', stderr: `gh: ${refused}\n`, code: 1 };
    }
    const r = await new Promise<GhResult>((resolve) => {
      const child = execFile(
        this.o.ghBin ?? 'gh',
        argv,
        { cwd: run.cwd, env: this.env(), timeout: 120_000, maxBuffer: MAX_OUTPUT, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve({
            stdout: String(stdout),
            stderr: String(stderr) || (err && code === 1 && !stdout ? `gh: ${err.message}\n` : ''),
            code,
          });
        },
      );
      child.stdin?.end();
    });
    log.info({ exit: r.code }, 'gh call');
    return r;
  }
}
