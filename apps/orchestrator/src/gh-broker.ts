// Docs/decisions/0081: the gh broker. Agents hold no GitHub login; a local run's `gh` shim posts its argv here with the
// run's capability. Read-only commands run with the operator's login, in an empty folder of the broker's own (never the
// agent's, whose git config the agent writes), with GH_REPO naming the run's repository; anything that could write,
// reveal the login or reach another host is refused with the reason.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliCommand, isFactorySecretName } from '@factory/harness';
import type { GhBrokerGrant, GhBrokerLink } from '@factory/harness';
import type { Logger } from 'pino';

/**
 * The flags of a read command: `-s/--long` names a flag with its short form, a trailing `=` takes a value, `@` takes a
 * repository (OWNER/REPO, never a host).
 */
const OUT = '-q/--jq= --json= -t/--template=';
const REPO = '-R/--repo@';
const READS: Record<string, string> = {
  'repo view': `-b/--branch= ${OUT}`,
  'repo list': `--archived --fork -l/--language= -L/--limit= --no-archived --source --topic= --visibility= ${OUT}`,
  'issue view': `-c/--comments ${OUT} ${REPO}`,
  'issue list': `--app= -a/--assignee= -A/--author= -l/--label= -L/--limit= --mention= -m/--milestone= -S/--search= -s/--state= --type= ${OUT} ${REPO}`,
  'issue status': `${OUT} ${REPO}`,
  'pr view': `-c/--comments ${OUT} ${REPO}`,
  'pr list': `--app= -a/--assignee= -A/--author= -B/--base= -d/--draft -H/--head= -l/--label= -L/--limit= -S/--search= -s/--state= ${OUT} ${REPO}`,
  'pr diff': `--color= -e/--exclude= --name-only --patch ${REPO}`,
  'pr checks': `--required -q/--jq= --json= -t/--template= ${REPO}`,
  'pr status': `-c/--conflict-status ${OUT} ${REPO}`,
  'release view': `${OUT} ${REPO}`,
  'release list': `--exclude-drafts --exclude-pre-releases -L/--limit= -O/--order= ${OUT} ${REPO}`,
  'run view': `-a/--attempt= --exit-status -j/--job= --log --log-failed -v/--verbose ${OUT} ${REPO}`,
  'run list': `-a/--all -b/--branch= -c/--commit= --created= -e/--event= -L/--limit= -s/--status= -u/--user= -w/--workflow= ${OUT} ${REPO}`,
  'workflow view': `-r/--ref= -y/--yaml ${REPO}`,
  'workflow list': `-a/--all -L/--limit= ${OUT} ${REPO}`,
  'label list': `-L/--limit= --order= -S/--search= --sort= ${OUT} ${REPO}`,
  'search issues': `--app= --archived --assignee= --author= --closed= --commenter= --comments= --created= --include-prs --interactions= --involves= --label= --language= -L/--limit= --locked --match= --mentions= --milestone= --no-assignee --no-label --no-milestone --no-project --order= --owner= --project= --reactions= --search-type= --sort= --state= --team-mentions= --updated= --visibility= ${OUT} ${REPO}`,
  'search prs': `--app= --archived --assignee= --author= -B/--base= --checks= --closed= --commenter= --comments= --created= --draft -H/--head= --interactions= --involves= --label= --language= -L/--limit= --locked --match= --mentions= --merged --merged-at= --milestone= --no-assignee --no-label --no-milestone --no-project --order= --owner= --project= --reactions= --review= --review-requested= --reviewed-by= --sort= --state= --team-mentions= --updated= --visibility= ${OUT} ${REPO}`,
  'search code': `--extension= --filename= --language= -L/--limit= --match= --owner= --size= ${OUT} ${REPO}`,
  'search repos': `--archived --created= --followers= --forks= --good-first-issues= --help-wanted-issues= --include-forks= --language= --license= -L/--limit= --match= --number-topics= --order= --owner= --size= --sort= --stars= --topic= --updated= --visibility= ${OUT}`,
  'search commits': `--author= --author-date= --author-email= --author-name= --committer= --committer-date= --committer-email= --committer-name= --hash= -L/--limit= --merge --order= --owner= --parent= --sort= --tree= --visibility= ${OUT} ${REPO}`,
  // `auth status` only: no flags, so the login is never shown.
  'auth status': '',
  // `gh api` has its own rules (apiRefusal); these are its flags.
  api: `-X/--method= -f/--raw-field= -F/--field= -H/--header= --paginate --slurp -i/--include --silent --cache= ${OUT}`,
};

type Kind = 'bool' | 'value' | 'repo';
type Flags = { kinds: Map<string, Kind>; short: Map<string, string> };
const FLAGS = new Map<string, Flags>();
function flagsOf(command: string): Flags | null {
  const spec = READS[command];
  if (spec === undefined) return null;
  let f = FLAGS.get(command);
  if (!f) {
    f = { kinds: new Map([['--help', 'bool']]), short: new Map([['-h', '--help']]) };
    for (const t of spec.split(/\s+/).filter(Boolean)) {
      const kind: Kind = t.endsWith('=') ? 'value' : t.endsWith('@') ? 'repo' : 'bool';
      const names = (kind === 'bool' ? t : t.slice(0, -1)).split('/');
      const long = names.at(-1)!;
      f.kinds.set(long, kind);
      if (names.length === 2) f.short.set(names[0]!, long);
    }
    FLAGS.set(command, f);
  }
  return f;
}

const REPO_SPEC = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The command, its flags (by long name) and its arguments, or why it is refused. */
function parse(
  argv: string[],
): { command: string; flags: [string, string | null][]; args: string[] } | string {
  // The command words come first, literally: gh resolves a command past unknown flags, so none may precede them.
  const two = `${argv[0] ?? ''} ${argv[1] ?? ''}`;
  const command = argv[0] === 'api' ? 'api' : two;
  const f = flagsOf(command);
  if (!f) {
    const group = argv[0] ?? '';
    if (group.startsWith('-') || (argv[1] ?? '').startsWith('-'))
      return 'put `gh <group> <command>` first, then its flags';
    return Object.keys(READS).some((c) => c.startsWith(`${group} `))
      ? `\`gh ${two.trim()}\` could change GitHub; agents only read`
      : `\`gh ${group}\` is not one of the read commands agents may run`;
  }
  const flags: [string, string | null][] = [];
  const args: string[] = [];
  const rest = argv.slice(command === 'api' ? 1 : 2);
  let positional = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (positional || !a.startsWith('-') || a === '-') {
      args.push(a);
      continue;
    }
    if (a === '--') {
      positional = true;
      continue;
    }
    let name: string;
    let attached: string | null = null;
    if (a.startsWith('--')) {
      const at = a.indexOf('=');
      name = at < 0 ? a : a.slice(0, at);
      attached = at < 0 ? null : a.slice(at + 1);
    } else {
      // `-Xvalue` and `-X=value` give a short flag its value, as gh reads them; clusters of short flags are refused.
      name = f.short.get(a.slice(0, 2)) ?? a.slice(0, 2);
      if (a.length > 2) {
        const k = f.kinds.get(name);
        if (k === undefined || k === 'bool')
          return `write \`${a}\` as separate flags, each with its value after a space`;
        attached = a.slice(2).replace(/^=/, '');
      }
    }
    const kind = f.kinds.get(name);
    if (!kind) {
      if (name === '--web' || name === '-w') return 'opening a browser is not available to agents';
      if (command === 'auth status') return 'the login is not shown to agents';
      if (name === '--input') return 'agents send `gh api` fields inline, not files';
      return `\`${a}\` is not a flag agents may use with \`gh ${command}\``;
    }
    if (kind === 'bool') {
      if (attached !== null && attached !== 'true' && attached !== 'false')
        return `\`${name}\` takes no value`;
      flags.push([name, attached]);
      continue;
    }
    const value = attached ?? rest[++i] ?? null;
    if (kind === 'repo' && (value === null || !value.split(',').every((r) => REPO_SPEC.test(r))))
      return `\`${name}\` takes OWNER/REPO, without a host`;
    flags.push([name, value]);
  }
  if (args.some((a) => a.includes('://')))
    return 'agents name issues, pull requests and repositories without URLs';
  if (command === 'repo view' && args.some((a) => !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/.test(a)))
    return '`gh repo view` takes OWNER/REPO, without a host';
  return { command, flags, args };
}

/** Why `gh <argv>` is refused, or null when it only reads. */
export function ghRefusal(argv: string[]): string | null {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === 'version')) return null;
  const p = parse(argv);
  if (typeof p === 'string') return p;
  return p.command === 'api' ? apiRefusal(p.flags, p.args) : null;
}

/** A GraphQL document that only reads: one or more `query` operations (or the `{ … }` shorthand), no mutation. */
function graphqlReads(doc: string): boolean {
  const text = doc.replace(/#[^\n\r]*/g, ' ').trim();
  if (/\b(mutation|subscription)\b/i.test(text)) return false;
  return /^(query\b|\{)/.test(text);
}

/** `gh api`: GET only, or a GraphQL query (not a mutation), on the configured host. */
function apiRefusal(flags: [string, string | null][], args: string[]): string | null {
  if (args.length !== 1) return '`gh api` takes one endpoint';
  const endpoint = args[0]!;
  if (endpoint.includes('//') || endpoint.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(endpoint))
    return 'agents call endpoints by path, on the configured host';
  let method: string | null = null;
  const fields: [string, string][] = [];
  for (const [name, value] of flags) {
    if (name === '--method') method = (value ?? '').toUpperCase();
    else if (name === '--raw-field' || name === '--field') {
      const v = value ?? '';
      const at = v.indexOf('=');
      const key = at < 0 ? v : v.slice(0, at);
      const val = at < 0 ? '' : v.slice(at + 1);
      if (name === '--field' && val.startsWith('@')) return 'agents send field values inline, not from files';
      fields.push([key, val]);
    } else if (name === '--header') {
      if (!/^accept\s*:/i.test(value ?? '')) return 'agents may set no request headers but Accept';
    }
  }
  if (endpoint === 'graphql') {
    if (method !== null && method !== 'POST') return `\`${method}\` is not a GraphQL query`;
    const query = fields.filter(([k]) => k === 'query');
    if (query.length !== 1 || !graphqlReads(query[0]![1]))
      return 'GraphQL mutations change GitHub; agents send one `query` that only reads';
    return null;
  }
  // Fields make the request a POST unless the method is GET, when they are the query string.
  if (method === null && fields.length) return 'fields make `gh api` a POST; agents only read';
  if ((method ?? 'GET') !== 'GET') return `\`gh api -X ${method}\` changes GitHub; agents only read`;
  return null;
}

export type GhResult = { stdout: string; stderr: string; code: number };
const MAX_OUTPUT = 4_000_000;

/** Capabilities of live runs and the calls they make. One per orchestrator. */
export class GhBroker implements GhBrokerLink {
  private readonly runs = new Map<string, { runId: string; repo: Promise<string | null> }>();
  private readonly byRun = new Map<string, string>();
  private home: string | null = null;

  constructor(
    private readonly o: {
      /** Where the broker listens; null while the HTTP server is not running (worker mode). */
      url: () => string | null;
      ghBin?: string;
      logger: Logger;
      env?: NodeJS.ProcessEnv;
      /** The run's GitHub repository as OWNER/REPO, for GH_REPO. */
      repoFor?: (runId: string) => Promise<string | null>;
    },
  ) {}

  open(runId: string, _cwd: string): GhBrokerGrant | null {
    const url = this.o.url();
    if (!url) return null;
    this.close(runId);
    const token = randomBytes(24).toString('base64url');
    const repo = (this.o.repoFor?.(runId) ?? Promise.resolve(null)).catch(() => null);
    this.runs.set(token, { runId, repo });
    this.byRun.set(runId, token);
    return { url, token };
  }

  close(runId: string): void {
    const token = this.byRun.get(runId);
    if (token) this.runs.delete(token);
    this.byRun.delete(runId);
  }

  /** The operator's environment for `gh`: everything but the factory's own settings and secrets. */
  private env(repo: string | null): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.o.env ?? process.env))
      if (v !== undefined && !isFactorySecretName(k)) out[k] = v;
    if (repo) out.GH_REPO = repo;
    return { ...out, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
  }

  /** The broker's own empty folder, where `gh` runs: no repository, so no git config an agent wrote. */
  private cwd(): string {
    this.home ??= mkdtempSync(join(tmpdir(), 'factory-gh-'));
    return this.home;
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
    const repo = await run.repo;
    const r = await new Promise<GhResult>((resolve) => {
      const child = execFile(
        ...cliCommand(this.o.ghBin ?? 'gh', argv),
        { cwd: this.cwd(), env: this.env(repo), timeout: 120_000, maxBuffer: MAX_OUTPUT, windowsHide: true },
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
