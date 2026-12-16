// Environment checks for `factory doctor`, `factory start` and the console's setup wizard (docs/decisions/0016).
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import pg from 'pg';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export type EnvCheck = { id: string; label: string; status: CheckStatus; detail: string; fix: string | null };

/** Runs a command and returns its stdout, or null when it is missing or fails. */
export type Exec = (bin: string, args: string[]) => Promise<string | null>;

export const execVersion: Exec = (bin, args) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: 15_000, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout) =>
      resolve(err ? null : String(stdout)),
    );
  });

export type DoctorOptions = {
  exec?: Exec;
  nodeVersion?: string;
  /** Checked with `select 1` when given. */
  databaseUrl?: string | null;
  /** The CLI will start the embedded Postgres, which refuses to run as root. */
  embeddedPostgres?: boolean;
  isRoot?: boolean;
  /** A GitHub binding exists or is planned, and brings its own token: gh becomes required, its login does not. */
  github?: boolean;
  /** A project uses the Docker sandbox: docker becomes required. */
  docker?: boolean;
  /** Docs/decisions/0072: the operator's global CLAUDE.md, which every agent run loads. */
  claudeMd?: string | null;
};

/** Docs/decisions/0072: past this, the global CLAUDE.md is a cost on every agent turn. */
export const CLAUDE_MD_WARN_CHARS = 6_000;

/** The operator's global CLAUDE.md, when it holds more than general collaboration norms. */
export function claudeMdCheck(path: string): EnvCheck | null {
  let size: number;
  try {
    size = readFileSync(path, 'utf8').length;
  } catch {
    return null;
  }
  const big = size > CLAUDE_MD_WARN_CHARS;
  return {
    id: 'claude-md',
    label: 'Global CLAUDE.md',
    status: big ? 'warn' : 'ok',
    detail: `${path}: ${size} characters, loaded into every agent run`,
    fix: big
      ? "Keep only general collaboration norms there; put a project's rules in that project's CLAUDE.md, and a role's in its agent (Agent roles in the console)."
      : null,
  };
}

function versionOf(out: string | null): string | null {
  if (!out) return null;
  return out.match(/\d+\.\d+\.\d+/)?.[0] ?? out.trim().split('\n')[0] ?? null;
}

export async function runDoctor(o: DoctorOptions = {}): Promise<EnvCheck[]> {
  const exec = o.exec ?? execVersion;
  const checks: EnvCheck[] = [];
  const add = (c: EnvCheck) => checks.push(c);

  const node = o.nodeVersion ?? process.versions.node;
  const major = Number(node.split('.')[0]);
  add({
    id: 'node',
    label: 'Node.js',
    status: major >= 22 ? 'ok' : 'fail',
    detail: `Node ${node}`,
    fix: major >= 22 ? null : 'Install Node.js 22 or newer.',
  });

  const [git, gh, claude, codex, docker] = await Promise.all([
    exec('git', ['--version']),
    exec('gh', ['--version']),
    exec('claude', ['--version']),
    exec('codex', ['--version']),
    exec('docker', ['--version']),
  ]);
  add({
    id: 'git',
    label: 'git',
    status: git ? 'ok' : 'fail',
    detail: git ? `git ${versionOf(git)}` : 'git not found',
    fix: git ? null : 'Install git; every task runs in a git worktree.',
  });
  // Docs/decisions/0127: an installed gh is not enough; it needs a login of its own or a project's token.
  const ghSignedIn = gh ? (await exec('gh', ['auth', 'status'])) !== null : false;
  add({
    id: 'gh',
    label: 'GitHub CLI',
    status: !gh ? (o.github ? 'fail' : 'warn') : ghSignedIn || o.github ? 'ok' : 'warn',
    detail: !gh
      ? 'gh not found'
      : ghSignedIn
        ? `gh ${versionOf(gh)}, signed in`
        : o.github
          ? `gh ${versionOf(gh)}; not signed in itself, so GitHub projects use their own token (FACTORY_GITHUB_TOKEN)`
          : `gh ${versionOf(gh)}, but not signed in, and no project has a GitHub token`,
    fix: !gh
      ? 'Install the GitHub CLI (https://cli.github.com); the factory talks to GitHub through it.'
      : ghSignedIn || o.github
        ? null
        : "Run `gh auth login`, or put FACTORY_GITHUB_TOKEN in the project's project.env.",
  });
  add({
    id: 'claude',
    label: 'Claude Code',
    status: claude ? 'ok' : codex ? 'warn' : 'fail',
    detail: claude
      ? `claude ${versionOf(claude)}; runs use your own login (run \`claude\` once to sign in)`
      : 'claude not found',
    fix: claude ? null : 'npm install -g @anthropic-ai/claude-code, then run `claude` once to sign in.',
  });
  add({
    id: 'codex',
    label: 'Codex CLI',
    status: codex ? 'ok' : claude ? 'warn' : 'fail',
    detail: codex ? `codex ${versionOf(codex)}` : 'codex not found; roles on Codex fall back to Claude Code',
    fix: codex ? null : 'npm install -g @openai/codex, then `codex login` (optional).',
  });
  add({
    id: 'docker',
    label: 'Docker',
    status: docker ? 'ok' : o.docker ? 'fail' : 'warn',
    detail: docker ? `docker ${versionOf(docker)}` : 'docker not found; only the local sandbox is available',
    fix: docker ? null : 'Install Docker to run workers in containers (sandbox.mode: docker).',
  });

  const md = o.claudeMd ? claudeMdCheck(o.claudeMd) : null;
  if (md) add(md);

  if (o.embeddedPostgres) {
    const root = o.isRoot ?? userInfo().uid === 0;
    add({
      id: 'postgres',
      label: 'Postgres',
      status: root ? 'fail' : 'ok',
      detail: root ? 'Postgres refuses to run as root' : 'Embedded PostgreSQL 16, started by the factory',
      fix: root ? 'Run as a normal user, or set FACTORY_DATABASE_URL to a Postgres 16 database.' : null,
    });
  } else if (o.databaseUrl) {
    const error = await pingDatabase(o.databaseUrl);
    add({
      id: 'postgres',
      label: 'Postgres',
      status: error ? 'fail' : 'ok',
      detail: error ? `${redactUrl(o.databaseUrl)}: ${error}` : redactUrl(o.databaseUrl),
      fix: error ? 'Start Postgres (docker compose up -d) or fix the database URL.' : null,
    });
  }
  return checks;
}

export async function pingDatabase(url: string): Promise<string | null> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    await client.query('select 1');
    return null;
  } catch (err) {
    return (err as Error).message;
  } finally {
    await client.end().catch(() => {});
  }
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(invalid URL)';
  }
}

/** Docs/decisions/0072: where the operator's Claude config lives, for the CLI (it has no harness dependency). */
export { operatorClaudeDir } from '@factory/harness';
