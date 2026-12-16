import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execa } from 'execa';

export type GitResult = { stdout: string; stderr: string; exitCode: number };

export async function git(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; allowFail?: boolean; clean?: boolean } = {},
): Promise<GitResult> {
  const r = await execa('git', args, {
    cwd,
    reject: false,
    // Docs/decisions/0086: `clean` gives git none of the factory's secrets, only the variables given.
    ...(opts.clean ? { extendEnv: false } : {}),
    env: { ...(opts.clean ? hostEnv() : {}), GIT_TERMINAL_PROMPT: '0', ...opts.env },
  });
  const out = { stdout: String(r.stdout).trim(), stderr: String(r.stderr).trim(), exitCode: r.exitCode ?? 1 };
  if (out.exitCode !== 0 && !opts.allowFail)
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${out.stderr || out.stdout}`);
  return out;
}

/**
 * The process environment without the factory's settings and secrets and without a GitHub login: what the
 * factory's own git commands see (docs/decisions/0086).
 */
export function hostEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source))
    if (
      v !== undefined &&
      !/^(FACTORY_|JEV_)/i.test(k) &&
      !/^(TEST_)?DATABASE_URL$/i.test(k) &&
      !/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/i.test(k)
    )
      out[k] = v;
  return out;
}

/** 'GH #142' -> 'gh-142', 'STO-91' -> 'sto-91'. Used in branch and directory names. */
export function slugKey(externalKey: string): string {
  return externalKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const integrationBranch = (externalKey: string): string => `factory/${slugKey(externalKey)}`;
/** Not `factory/<key>/<task>` as in section 11.3: git cannot hold that next to `factory/<key>` (docs/decisions/0003). */
export const taskBranch = (externalKey: string, taskKey: string): string =>
  `factory/tasks/${slugKey(externalKey)}/${slugKey(taskKey)}`;

export type WorkspaceOptions = {
  factoryHome: string;
  projectSlug: string;
  /** Clone URL without credentials: an https URL, or a local path in tests. */
  remoteUrl: string;
  defaultBranch: string;
  author?: { name: string; email: string };
  /**
   * Docs/decisions/0081: the login for the remote. Only the factory's own git commands get it, through a credential
   * helper that reads it from their environment, so it is never written to the clone's config, which every task
   * worktree (and a container run) can read.
   */
  credentials?: { username: string; password: string };
};

/**
 * Docs/decisions/0081: git asks this helper for the login; it answers from variables set on that one git process,
 * and only for the remote's own protocol and host (docs/decisions/0086), so a URL rewritten to another host gets
 * nothing. The empty `credential.helper` first clears helpers from the operator's git config, so no other login is
 * used.
 */
export const CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; p=; h=; while IFS= read -r l; do test -n "$l" || break; case "$l" in protocol=*) p="${l#protocol=}";; host=*) h="${l#host=}";; esac; done; test "$p" = "$FACTORY_GIT_PROTOCOL" && test "$h" = "$FACTORY_GIT_HOST" || exit 0; echo "username=$FACTORY_GIT_USERNAME"; echo "password=$FACTORY_GIT_PASSWORD"; }; f';

/** Git commands that talk to the remote: the only ones that get the login (docs/decisions/0086). */
const NETWORK = new Set(['clone', 'fetch', 'push', 'pull', 'ls-remote']);

/** Where hooks would be: nowhere, so a hook an agent wrote in the clone never runs in the factory's git. */
const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * The clone's own config keys the factory keeps (docs/decisions/0086). Every other key is removed before the factory
 * runs git there: an agent can write the shared config, and keys like `include.path`, `url.*.insteadOf`, `http.*`,
 * `core.sshCommand`, `filter.*`, `merge.*.driver` or `extensions.worktreeConfig` would run its commands or send the
 * login elsewhere from the factory's git.
 */
export const KEPT_CONFIG =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.origin\.(url|fetch)|branch\..+\.(remote|merge)|extensions\.objectformat|user\.(name|email)|init\.defaultbranch|gc\.[a-z]+|lfs\.repositoryformatversion)$/;

/** The user and password a clone URL carries (`https://user:pass@host/…`), or undefined. */
export function credentialsIn(url: string): { username: string; password: string } | undefined {
  try {
    const u = new URL(url);
    return u.password
      ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** A clone URL with any user and password removed, so it can be stored in a clone's config. */
export function withoutCredentials(url: string): string {
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return url;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return url;
  }
}

/** Files changed on `head` relative to the merge base with `base`. */
export async function changedFiles(cwd: string, base: string, head = 'HEAD'): Promise<string[]> {
  const r = await git(cwd, ['diff', '--name-only', `${base}...${head}`]);
  return r.stdout ? r.stdout.split('\n') : [];
}

/** Files whose diff says nothing a judge can use: lockfiles, generated maps, minified bundles. */
const NOISE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum)$|\.(min\.js|min\.css|map|snap)$/;

/**
 * Docs/decisions/0078: the change itself, for whoever judges it. Each file's patch (3 lines of context) in order:
 * files named in `prefer` first (the ones the report's evidence cites), then the rest; lockfiles and generated files
 * are named but not shown, and a file's patch is cut at `perFile` characters. The whole stops at `maxChars`.
 */
export async function diffExcerpt(
  cwd: string,
  base: string,
  o: { maxChars?: number; perFile?: number; prefer?: string[] } = {},
  head = 'HEAD',
): Promise<string> {
  const maxChars = o.maxChars ?? 12_000;
  const perFile = o.perFile ?? 4_000;
  const files = await changedFiles(cwd, base, head).catch(() => [] as string[]);
  if (!files.length) return '';
  const prefer = o.prefer ?? [];
  const cited = (f: string) => prefer.some((p) => p.includes(f));
  const ordered = [...files.filter(cited), ...files.filter((f) => !cited(f))];
  const out: string[] = [];
  const skipped: string[] = [];
  let used = 0;
  for (const f of ordered) {
    if (NOISE.test(f)) {
      skipped.push(f);
      continue;
    }
    if (used >= maxChars) {
      skipped.push(f);
      continue;
    }
    const r = await git(cwd, ['diff', '--unified=3', '--no-color', `${base}...${head}`, '--', f], {
      allowFail: true,
    });
    let patch = r.stdout;
    if (!patch) continue;
    const room = Math.min(perFile, maxChars - used);
    if (patch.length > room)
      patch = `${patch.slice(0, room)}\n[… ${patch.length - room} more characters of ${f}]`;
    out.push(patch);
    used += patch.length;
  }
  if (skipped.length) out.push(`[not shown: ${skipped.join(', ')}]`);
  return out.join('\n');
}

export type DiffStat = { files: number; added: number; removed: number; text: string };

export async function diffStat(cwd: string, base: string, head = 'HEAD'): Promise<DiffStat> {
  const num = await git(cwd, ['diff', '--numstat', `${base}...${head}`]);
  let added = 0;
  let removed = 0;
  let files = 0;
  for (const line of num.stdout.split('\n').filter(Boolean)) {
    const [a, d] = line.split('\t');
    files += 1;
    added += Number(a) || 0;
    removed += Number(d) || 0;
  }
  const text = (await git(cwd, ['diff', '--stat', `${base}...${head}`])).stdout;
  return { files, added, removed, text };
}

export type MergeResult = { ok: true; commit: string } | { ok: false; conflicts: string[] };

/**
 * Docs/decisions/0061: people pushed commits to the item's branch that conflict with the factory's own. The factory
 * pushes nothing over them; a person decides.
 */
export class IntegrationDiverged extends Error {
  constructor(
    readonly branch: string,
    readonly conflicts: string[],
    /** Where the factory's own work went instead, for a person to merge: `<branch>-unmerged`. */
    readonly unmerged: string,
  ) {
    super(`${branch} on the remote has commits that conflict with the factory's: ${conflicts.join(', ')}`);
  }
}

/** The branch the factory's work goes to when it conflicts with what people pushed (docs/decisions/0061). */
export const unmergedBranch = (externalKey: string): string => `${integrationBranch(externalKey)}-unmerged`;

/** What `pullIntegration` did with the remote branch. */
export type PullResult =
  | { ok: true; pulled: 'none' | 'fast-forward' | 'merge'; remote: string | null }
  | { ok: false; conflicts: string[]; remote: string };

/**
 * A project's checkouts (docs/decisions/0057): <home>/projects/<slug>/workspace. A project cloned before 0057 keeps
 * <home>/workspaces/<slug>: git worktrees record absolute paths, so moving the folder would break them.
 */
export function workspaceRoot(factoryHome: string, projectSlug: string): string {
  const legacy = join(factoryHome, 'workspaces', projectSlug);
  return existsSync(legacy) ? legacy : join(factoryHome, 'projects', projectSlug, 'workspace');
}

/**
 * Section 11.3 branches: one clone per project, an integration branch per work item, and a worktree per
 * task branched from the integration head. Only this class pushes, and only the integration branch.
 */
export class WorkspaceManager {
  readonly root: string;
  readonly repoDir: string;
  private readonly author: { name: string; email: string };

  constructor(private readonly opts: WorkspaceOptions) {
    this.root = workspaceRoot(opts.factoryHome, opts.projectSlug);
    this.repoDir = join(this.root, 'repo');
    this.author = opts.author ?? { name: 'Software Factory', email: 'factory@localhost' };
  }

  /** An operator's repo_url may carry its login; it goes to the helper like the binding's token. */
  private get login() {
    return this.opts.credentials ?? credentialsIn(this.opts.remoteUrl);
  }

  /** The remote's protocol and host, as git's credential protocol names them. */
  private get remoteHost(): { protocol: string; host: string } | null {
    try {
      const u = new URL(this.opts.remoteUrl);
      return { protocol: u.protocol.replace(/:$/, ''), host: u.host };
    } catch {
      return null;
    }
  }

  private gitEnv(network: boolean): Record<string, string> {
    const login = network ? this.login : undefined;
    const remote = this.remoteHost;
    return {
      GIT_AUTHOR_NAME: this.author.name,
      GIT_AUTHOR_EMAIL: this.author.email,
      GIT_COMMITTER_NAME: this.author.name,
      GIT_COMMITTER_EMAIL: this.author.email,
      ...(login && remote
        ? {
            FACTORY_GIT_USERNAME: login.username,
            FACTORY_GIT_PASSWORD: login.password,
            FACTORY_GIT_PROTOCOL: remote.protocol,
            FACTORY_GIT_HOST: remote.host,
          }
        : {}),
    };
  }

  /**
   * Docs/decisions/0081: the remote's login reaches git through the helper, never through its config, and only on
   * commands that talk to the remote. Docs/decisions/0086: no hook or fsmonitor an agent wrote runs, and network
   * commands verify TLS without a proxy whatever a config says.
   */
  private gitArgs(args: string[], network: boolean): string[] {
    const safe = ['-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'core.fsmonitor=false'];
    if (!network) return [...safe, ...args];
    const login = this.login
      ? ['-c', 'credential.helper=', '-c', `credential.helper=${CREDENTIAL_HELPER}`]
      : [];
    return [...safe, '-c', 'http.sslVerify=true', '-c', 'http.proxy=', ...login, ...args];
  }

  /** The config file every checkout of the clone shares, and its size and time when it was last cleaned. */
  private cleanedConfig: string | null = null;
  private cleaning: Promise<void> | null = null;

  /**
   * Docs/decisions/0086: removes the config keys the factory does not keep (KEPT_CONFIG) and puts the remote back,
   * before the factory's git reads the clone's config. Checked by the file's size and time, and always before a
   * command that talks to the remote.
   */
  private async cleanConfig(network: boolean): Promise<void> {
    const file = join(this.repoDir, '.git', 'config');
    let stamp: string;
    try {
      const st = statSync(file);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      return;
    }
    if (!network && stamp === this.cleanedConfig) return;
    this.cleaning ??= (async () => {
      const raw = await git(this.repoDir, ['config', '--local', '--list', '-z'], {
        clean: true,
        allowFail: true,
      });
      const remote = withoutCredentials(this.opts.remoteUrl);
      for (const entry of raw.stdout.split('\0').filter(Boolean)) {
        const nl = entry.indexOf('\n');
        const key = nl < 0 ? entry : entry.slice(0, nl);
        const value = nl < 0 ? '' : entry.slice(nl + 1);
        if (key === 'remote.origin.url' && value !== remote)
          await git(this.repoDir, ['config', '--local', '--replace-all', key, remote], { clean: true });
        else if (!KEPT_CONFIG.test(key))
          await git(this.repoDir, ['config', '--local', '--unset-all', key], {
            clean: true,
            allowFail: true,
          });
      }
      const st = statSync(file);
      this.cleanedConfig = `${st.size}:${st.mtimeMs}`;
    })().finally(() => {
      this.cleaning = null;
    });
    await this.cleaning;
  }

  /**
   * Git commands in the shared clone run one at a time: work items run in parallel, and two fetches, a fetch and
   * a `worktree add`, or two checkouts there collide on git's lock files (docs/decisions/0033). Commands inside a
   * worktree run freely.
   */
  private repoLock: Promise<unknown> = Promise.resolve();
  private cloning: Promise<void> | null = null;
  /** Work on one item's integration branch (pull, merge, push) runs one step at a time (docs/decisions/0061). */
  private readonly itemLocks = new Map<string, Promise<unknown>>();

  private serial<T>(externalKey: string, fn: () => Promise<T>): Promise<T> {
    const key = slugKey(externalKey);
    const prev = this.itemLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.itemLocks.set(key, settled);
    void settled.then(() => {
      if (this.itemLocks.get(key) === settled) this.itemLocks.delete(key);
    });
    return next;
  }

  private g(cwd: string, args: string[], allowFail = false): Promise<GitResult> {
    const network = NETWORK.has(args[0] ?? '');
    const run = async () => {
      await this.cleanConfig(network);
      return git(cwd, this.gitArgs(args, network), { env: this.gitEnv(network), allowFail, clean: true });
    };
    if (cwd !== this.repoDir && cwd !== this.root) return run();
    const next = this.repoLock.then(run, run);
    this.repoLock = next.catch(() => undefined);
    return next;
  }

  /**
   * Clones on first use, otherwise fetches. The clone's own checkout then follows the remote default branch:
   * triage, planning and skills read files from repoDir, so it must not stay at the first clone.
   */
  async ensureRepo(): Promise<void> {
    if (!existsSync(join(this.repoDir, '.git'))) {
      // Callers that arrive during the first clone wait for it instead of cloning again.
      this.cloning ??= (async () => {
        mkdirSync(this.root, { recursive: true });
        await this.g(this.root, ['clone', '--quiet', withoutCredentials(this.opts.remoteUrl), 'repo']);
      })().finally(() => {
        this.cloning = null;
      });
      await this.cloning;
    } else {
      // Also takes a login out of the config of a clone made before 0081.
      await this.g(this.repoDir, ['remote', 'set-url', 'origin', withoutCredentials(this.opts.remoteUrl)]);
    }
    await this.g(this.repoDir, ['fetch', '--quiet', '--prune', 'origin']);
    const remote = `origin/${this.opts.defaultBranch}`;
    const known = await this.g(
      this.repoDir,
      ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`],
      true,
    );
    if (known.exitCode === 0)
      await this.g(this.repoDir, ['checkout', '--quiet', '--force', '-B', this.opts.defaultBranch, remote]);
  }

  async branchExists(branch: string): Promise<boolean> {
    return (
      (await this.g(this.repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], true))
        .exitCode === 0
    );
  }

  async head(ref: string): Promise<string> {
    return (await this.g(this.repoDir, ['rev-parse', ref])).stdout;
  }

  /** Cuts factory/<key> from the default branch when planning ends (idempotent). */
  async ensureIntegrationBranch(externalKey: string): Promise<string> {
    await this.ensureRepo();
    const branch = integrationBranch(externalKey);
    if (!(await this.branchExists(branch))) {
      const remote = await this.g(
        this.repoDir,
        ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
        true,
      );
      const start = remote.exitCode === 0 ? `origin/${branch}` : `origin/${this.opts.defaultBranch}`;
      // Two tasks of one item may get here together: the branch the other one made is as good.
      const made = await this.g(this.repoDir, ['branch', branch, start], true);
      if (made.exitCode !== 0 && !(await this.branchExists(branch)))
        throw new Error(`git branch ${branch} ${start} failed: ${made.stderr || made.stdout}`);
    }
    return branch;
  }

  worktreePath(externalKey: string, taskKey: string): string {
    return join(this.root, 'worktrees', slugKey(externalKey), slugKey(taskKey));
  }

  /**
   * Creates the task worktree from the integration head, or reuses it (rework resumes in the same
   * worktree, section 6.4). `fresh` resets an existing task branch to the integration head.
   */
  async ensureTaskWorktree(
    externalKey: string,
    taskKey: string,
    opts: { fresh?: boolean } = {},
  ): Promise<{ path: string; branch: string }> {
    const integration = await this.ensureIntegrationBranch(externalKey);
    // Docs/decisions/0061: a task starts from what people pushed to the branch too. A conflict between the two is
    // left for the push, which refuses to overwrite it.
    await this.serial(externalKey, () => this.adoptRemote(externalKey));
    const branch = taskBranch(externalKey, taskKey);
    const path = this.worktreePath(externalKey, taskKey);
    // A folder without its `.git` file is what a removal interrupted by a locked file leaves: start it again.
    if (existsSync(join(path, '.git')) && !opts.fresh) return { path, branch };
    if (existsSync(path)) await this.removeWorktree(path);
    await this.g(this.repoDir, ['worktree', 'prune']);
    mkdirSync(join(path, '..'), { recursive: true });
    await this.g(this.repoDir, ['worktree', 'add', '--quiet', '-B', branch, path, integration]);
    return { path, branch };
  }

  async removeWorktree(path: string): Promise<void> {
    await this.g(this.repoDir, ['worktree', 'remove', '--force', path], true);
    removeDir(path);
    await this.g(this.repoDir, ['worktree', 'prune'], true);
  }

  /** Commits whatever the agent left in the worktree; returns the new head (unchanged when clean). */
  async commitAll(worktree: string, message: string): Promise<{ commit: string; changed: boolean }> {
    await this.g(worktree, ['add', '-A']);
    const status = await this.g(worktree, ['status', '--porcelain']);
    if (status.stdout === '')
      return { commit: (await this.g(worktree, ['rev-parse', 'HEAD'])).stdout, changed: false };
    await this.g(worktree, ['commit', '--quiet', '--no-verify', '-m', message]);
    return { commit: (await this.g(worktree, ['rev-parse', 'HEAD'])).stdout, changed: true };
  }

  changedFiles(cwd: string, base: string, head = 'HEAD'): Promise<string[]> {
    return changedFiles(cwd, base, head);
  }

  diffStat(cwd: string, base: string, head = 'HEAD'): Promise<DiffStat> {
    return diffStat(cwd, base, head);
  }

  /**
   * Merges a task branch into the integration branch with --no-ff (section 11.3). A conflict is
   * aborted and reported with the conflicting files, which become rework feedback.
   */
  async mergeTask(externalKey: string, taskKey: string, message: string): Promise<MergeResult> {
    await this.ensureIntegrationBranch(externalKey);
    return this.serial(externalKey, async () => {
      await this.adoptRemote(externalKey);
      return this.mergeTaskNow(externalKey, taskKey, message);
    });
  }

  private async mergeTaskNow(externalKey: string, taskKey: string, message: string): Promise<MergeResult> {
    const integration = integrationBranch(externalKey);
    const branch = taskBranch(externalKey, taskKey);
    const mergeDir = join(this.root, 'merge', slugKey(externalKey));
    if (!existsSync(mergeDir)) {
      await this.g(this.repoDir, ['worktree', 'prune']);
      mkdirSync(join(mergeDir, '..'), { recursive: true });
      await this.g(this.repoDir, ['worktree', 'add', '--quiet', mergeDir, integration]);
    }
    const r = await this.g(mergeDir, ['merge', '--no-ff', '--no-edit', '-m', message, branch], true);
    if (r.exitCode === 0) return { ok: true, commit: (await this.g(mergeDir, ['rev-parse', 'HEAD'])).stdout };
    const conflicts = (await this.g(mergeDir, ['diff', '--name-only', '--diff-filter=U'], true)).stdout
      .split('\n')
      .filter(Boolean);
    await this.g(mergeDir, ['merge', '--abort'], true);
    return { ok: false, conflicts: conflicts.length ? conflicts : [r.stderr || r.stdout] };
  }

  /**
   * Docs/decisions/0028: brings a task branch up to the integration head before a reopened or rechecking run (a
   * fast-forward when the task branch was merged already). A conflict is aborted and left for the merge on accept,
   * which turns it into rework (section 11.3).
   */
  async syncTaskBranch(worktree: string, externalKey: string): Promise<MergeResult> {
    const integration = await this.ensureIntegrationBranch(externalKey);
    const r = await this.g(
      worktree,
      ['merge', '--no-edit', '-m', `factory: sync with ${integration}`, integration],
      true,
    );
    if (r.exitCode === 0) return { ok: true, commit: (await this.g(worktree, ['rev-parse', 'HEAD'])).stdout };
    const conflicts = (await this.g(worktree, ['diff', '--name-only', '--diff-filter=U'], true)).stdout
      .split('\n')
      .filter(Boolean);
    await this.g(worktree, ['merge', '--abort'], true);
    return { ok: false, conflicts: conflicts.length ? conflicts : [r.stderr || r.stdout] };
  }

  /** A detached worktree at `ref`, created once and reset to `ref` each time (nothing in it is kept). */
  private async detachedWorktree(path: string, ref: string): Promise<string> {
    const commit = (await this.g(this.repoDir, ['rev-parse', '--verify', `${ref}^{commit}`])).stdout;
    if (!existsSync(path)) {
      await this.g(this.repoDir, ['worktree', 'prune']);
      mkdirSync(join(path, '..'), { recursive: true });
      await this.g(this.repoDir, ['worktree', 'add', '--quiet', '--detach', path, commit]);
      return path;
    }
    await this.g(path, ['checkout', '--quiet', '--force', '--detach', commit]);
    await this.g(path, ['reset', '--quiet', '--hard', commit]);
    // Keeps ignored files, such as the excluded skill folders.
    await this.g(path, ['clean', '-fdq']);
    return path;
  }

  /**
   * Docs/decisions/0131: undoes changes to tracked files in `path` (a prepared checkout) and any commit made on top of
   * `head`, keeping untracked and ignored files such as installed dependencies. Returns the tracked files that changed.
   */
  async discardTrackedChanges(path: string, head: string): Promise<string[]> {
    // Against `head`, the commit before the agent ran: a commit it made is undone too.
    const changed = (await this.g(path, ['diff', '--name-only', head], true)).stdout
      .split('\n')
      .filter(Boolean);
    const now = (await this.g(path, ['rev-parse', 'HEAD'], true)).stdout;
    if (changed.length || now !== head) await this.g(path, ['reset', '--quiet', '--hard', head]);
    return changed;
  }

  /**
   * Docs/decisions/0131: the prepared environment in a checkout, the ignored files a project's tools put there
   * (installed dependencies, tool caches), as git lists them. The factory's own skill folders and harness folders are
   * not part of it.
   */
  async environmentEntries(path: string): Promise<string[]> {
    if (!existsSync(join(path, '.git'))) return [];
    const r = await this.g(
      path,
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'],
      true,
    );
    return r.stdout
      .split('\n')
      .map((x) => x.replace(/\/$/, ''))
      .filter(
        (x) =>
          x && !HARNESS_DIRS.has(x.split('/')[0]!) && !x.split('/').some((p) => p.startsWith('factory-')),
      );
  }

  /**
   * Docs/decisions/0131: carries the environment prepared in `from` into the checkout `to`, entry by entry, where `to`
   * lacks it: moved from a checkout about to be removed, else copied (entries over ENV_COPY_LIMIT_KB are left). Code
   * that is checked never moves: only ignored files do. A check that still lacks something is a fact for the supervisor.
   */
  async carryEnvironment(from: string, to: string, mode: 'move' | 'copy'): Promise<string[]> {
    if (!existsSync(join(to, '.git'))) return [];
    const carried: string[] = [];
    for (const entry of await this.environmentEntries(from)) {
      const target = join(to, entry);
      if (existsSync(target) || !existsSync(dirname(target))) continue;
      const source = join(from, entry);
      try {
        if (mode === 'move') renameSync(source, target);
        else {
          const du = await execa('du', ['-sk', source], { reject: false });
          if (Number(String(du.stdout).split('\t')[0]) > ENV_COPY_LIMIT_KB) continue;
          const cp = await execa('cp', ['-a', '--reflink=auto', source, target], { reject: false });
          if (cp.exitCode !== 0) {
            removeDir(target);
            continue;
          }
        }
        carried.push(entry);
      } catch {
        // A move across file systems or a vanished entry leaves it: preparing the checkout again is the fallback.
      }
    }
    return carried;
  }

  /** Docs/decisions/0029: the checker's throwaway worktree, at the integration head. */
  async checkerWorktree(externalKey: string): Promise<string> {
    return this.detachedWorktree(
      join(this.root, 'checker', slugKey(externalKey)),
      await this.ensureIntegrationBranch(externalKey),
    );
  }

  /** Docs/decisions/0029: a throwaway worktree at one commit, to run a check there (bisect). */
  async probeWorktree(externalKey: string, commit: string): Promise<string> {
    return this.detachedWorktree(join(this.root, 'probe', slugKey(externalKey)), commit);
  }

  /**
   * Docs/decisions/0067: a throwaway worktree at `ref` for an agent the supervisor asks to investigate. `name` keeps
   * investigations of one item apart; the caller removes it with removeWorktree.
   */
  async investigationWorktree(externalKey: string, name: string, ref: string): Promise<string> {
    return this.detachedWorktree(join(this.root, 'investigate', slugKey(externalKey), name), ref);
  }

  /** Where the integration branch started: its merge base with `baseRef` (the default branch). */
  async integrationBase(externalKey: string, baseRef: string): Promise<string> {
    const integration = await this.ensureIntegrationBranch(externalKey);
    return (await this.g(this.repoDir, ['merge-base', baseRef, integration])).stdout;
  }

  /** The task merges on the integration branch since `base`, oldest first (section 11.3: `--no-ff` merges). */
  async taskMerges(externalKey: string, base: string): Promise<Array<{ commit: string; subject: string }>> {
    const integration = await this.ensureIntegrationBranch(externalKey);
    const r = await this.g(this.repoDir, [
      'log',
      '--first-parent',
      '--merges',
      '--reverse',
      '--format=%H%x09%s',
      `${base}..${integration}`,
    ]);
    return r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [commit, subject] = line.split('\t');
        return { commit: commit!, subject: subject ?? '' };
      });
  }

  /** Where integrationCheckout puts the integration branch, whether or not it exists yet. */
  integrationCheckoutPath(externalKey: string): string {
    return join(this.root, 'merge', slugKey(externalKey));
  }

  /** Directory where the integration branch is checked out (for full checks before the PR). */
  async integrationCheckout(externalKey: string): Promise<string> {
    const integration = await this.ensureIntegrationBranch(externalKey);
    const mergeDir = this.integrationCheckoutPath(externalKey);
    if (!existsSync(mergeDir)) {
      await this.g(this.repoDir, ['worktree', 'prune']);
      mkdirSync(join(mergeDir, '..'), { recursive: true });
      await this.g(this.repoDir, ['worktree', 'add', '--quiet', mergeDir, integration]);
    }
    return mergeDir;
  }

  /**
   * Docs/decisions/0060: merges the remote default branch into the integration branch in the merge worktree, so a
   * pull request that is behind or conflicting comes up to date. `before` is the integration head it started from, for
   * `resetIntegration` when a check fails afterwards. A conflict is aborted and reported, and nothing moves.
   */
  async mergeDefault(externalKey: string): Promise<MergeResult & { before: string; base: string }> {
    await this.ensureIntegrationBranch(externalKey);
    return this.serial(externalKey, () => this.mergeDefaultNow(externalKey));
  }

  private async mergeDefaultNow(
    externalKey: string,
  ): Promise<MergeResult & { before: string; base: string }> {
    // Docs/decisions/0061: what people pushed comes first; a conflict there is reported like one with the default branch.
    const pulled = await this.adoptRemote(externalKey);
    const dir = await this.integrationCheckout(externalKey);
    const before = (await this.g(dir, ['rev-parse', 'HEAD'])).stdout;
    const remote = `origin/${this.opts.defaultBranch}`;
    const base = (await this.g(this.repoDir, ['rev-parse', remote])).stdout;
    if (!pulled.ok) return { ok: false, conflicts: pulled.conflicts, before, base };
    const r = await this.g(
      dir,
      [
        'merge',
        '--no-ff',
        '--no-edit',
        '-m',
        `factory: bring ${externalKey} up to date with ${remote}`,
        base,
      ],
      true,
    );
    if (r.exitCode === 0)
      return { ok: true, commit: (await this.g(dir, ['rev-parse', 'HEAD'])).stdout, before, base };
    const conflicts = (await this.g(dir, ['diff', '--name-only', '--diff-filter=U'], true)).stdout
      .split('\n')
      .filter(Boolean);
    await this.g(dir, ['merge', '--abort'], true);
    return { ok: false, conflicts: conflicts.length ? conflicts : [r.stderr || r.stdout], before, base };
  }

  /** Moves the integration branch back to `commit` (a refresh whose checks failed is not kept). */
  async resetIntegration(externalKey: string, commit: string): Promise<void> {
    await this.serial(externalKey, async () => {
      const dir = await this.integrationCheckout(externalKey);
      await this.g(dir, ['reset', '--quiet', '--hard', commit]);
    });
  }

  /**
   * Docs/decisions/0061: takes in what people pushed to the item's branch on the remote (fetched by
   * ensureIntegrationBranch): a fast-forward when the factory has nothing newer, a merge when both moved. A conflict is
   * aborted and reported; the local branch stays as it was.
   */
  async pullIntegration(externalKey: string): Promise<PullResult> {
    await this.ensureIntegrationBranch(externalKey);
    return this.serial(externalKey, () => this.adoptRemote(externalKey));
  }

  private async adoptRemote(externalKey: string): Promise<PullResult> {
    const branch = integrationBranch(externalKey);
    const known = await this.g(
      this.repoDir,
      ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
      true,
    );
    if (known.exitCode !== 0) return { ok: true, pulled: 'none', remote: null };
    const theirs = known.stdout;
    const ours = (await this.g(this.repoDir, ['rev-parse', `refs/heads/${branch}`])).stdout;
    const ancestor = async (a: string, b: string) =>
      (await this.g(this.repoDir, ['merge-base', '--is-ancestor', a, b], true)).exitCode === 0;
    if (theirs === ours || (await ancestor(theirs, ours)))
      return { ok: true, pulled: 'none', remote: theirs };
    const mergeDir = join(this.root, 'merge', slugKey(externalKey));
    if (await ancestor(ours, theirs)) {
      // The branch is checked out in the merge worktree when it exists; elsewhere it is only a ref.
      if (existsSync(mergeDir)) await this.g(mergeDir, ['merge', '--quiet', '--ff-only', theirs]);
      else await this.g(this.repoDir, ['branch', '--force', branch, theirs]);
      return { ok: true, pulled: 'fast-forward', remote: theirs };
    }
    const dir = await this.integrationCheckout(externalKey);
    const r = await this.g(
      dir,
      ['merge', '--no-ff', '--no-edit', '-m', `factory: take the commits pushed to ${branch}`, theirs],
      true,
    );
    if (r.exitCode === 0) return { ok: true, pulled: 'merge', remote: theirs };
    const conflicts = (await this.g(dir, ['diff', '--name-only', '--diff-filter=U'], true)).stdout
      .split('\n')
      .filter(Boolean);
    await this.g(dir, ['merge', '--abort'], true);
    return { ok: false, conflicts: conflicts.length ? conflicts : [r.stderr || r.stdout], remote: theirs };
  }

  /**
   * The only push in the factory: the integration branch, to origin. Docs/decisions/0061: it pulls first, so what people
   * pushed to the branch is kept, and the lease names the remote commit it saw, so a push that lands in between is
   * never overwritten (git refuses, and the next attempt pulls it). Throws IntegrationDiverged on a conflict.
   */
  async pushIntegration(externalKey: string): Promise<string> {
    const branch = await this.ensureIntegrationBranch(externalKey);
    return this.serial(externalKey, async () => {
      const pulled = await this.adoptRemote(externalKey);
      if (!pulled.ok) {
        // The factory's work is pushed beside the branch, so a person can merge it there and nothing is lost.
        const side = unmergedBranch(externalKey);
        await this.g(this.repoDir, ['push', '--quiet', '--force', 'origin', `${branch}:refs/heads/${side}`]);
        throw new IntegrationDiverged(branch, pulled.conflicts, side);
      }
      await this.g(this.repoDir, [
        'push',
        '--quiet',
        `--force-with-lease=refs/heads/${branch}:${pulled.remote ?? ''}`,
        'origin',
        `${branch}:${branch}`,
      ]);
      return branch;
    });
  }

  /** Removes every worktree of a work item (cleanup job, section 15). */
  async removeWorkItem(externalKey: string): Promise<boolean> {
    let removed = false;
    for (const dir of [
      join(this.root, 'worktrees', slugKey(externalKey)),
      join(this.root, 'merge', slugKey(externalKey)),
      join(this.root, 'checker', slugKey(externalKey)),
      join(this.root, 'probe', slugKey(externalKey)),
      join(this.root, 'investigate', slugKey(externalKey)),
    ]) {
      if (existsSync(dir)) {
        // A worktree is registered at its own path; the item folders hold one per task or investigation.
        for (const wt of await this.worktreesUnder(dir))
          await this.g(this.repoDir, ['worktree', 'remove', '--force', wt], true);
        removeDir(dir);
        removed = true;
      }
    }
    await this.g(this.repoDir, ['worktree', 'prune'], true);
    return removed;
  }

  /**
   * Docs/decisions/0069: a finished item leaves nothing behind. Its worktrees go, then its local branches (the
   * integration branch and its task branches), and the clone follows the default branch again, which now holds the
   * merged work. The remote branches stay: the PR and its history point at them. Returns the branches deleted.
   */
  async tidyWorkItem(externalKey: string): Promise<{ worktrees: boolean; branches: string[] }> {
    const worktrees = await this.removeWorkItem(externalKey);
    const branches: string[] = [];
    if (existsSync(join(this.repoDir, '.git'))) {
      const integration = integrationBranch(externalKey);
      const listed = await this.g(
        this.repoDir,
        [
          'for-each-ref',
          '--format=%(refname:short)',
          `refs/heads/${integration}`,
          `refs/heads/factory/tasks/${slugKey(externalKey)}/`,
        ],
        true,
      );
      for (const b of listed.stdout
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean)) {
        const r = await this.g(this.repoDir, ['branch', '--quiet', '-D', b], true);
        if (r.exitCode === 0) branches.push(b);
      }
      // The clone follows the default branch again: the merged work is there for the next item's planning.
      if (worktrees || branches.length) await this.ensureRepo().catch(() => undefined);
    }
    return { worktrees, branches };
  }

  /** Registered worktrees at or below `dir`. */
  private async worktreesUnder(dir: string): Promise<string[]> {
    const list = await this.g(this.repoDir, ['worktree', 'list', '--porcelain'], true);
    const norm = (p: string) => resolve(p).replace(/\\/g, '/').toLowerCase();
    const root = norm(dir);
    return list.stdout
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length).trim())
      .filter((p) => norm(p) === root || norm(p).startsWith(`${root}/`));
  }
}

/**
 * Removes a directory tree. On Windows a file an exited process held a moment ago can still be locked (EBUSY, EPERM):
 * rmSync retries those before it gives up.
 */
/** Folders the harnesses write in a checkout; they are never a project's environment (docs/decisions/0131). */
const HARNESS_DIRS = new Set(['.claude', '.codex', '.agents', '.factory']);
/** Docs/decisions/0131: an environment entry larger than this (2 GB) is not copied into another checkout. */
const ENV_COPY_LIMIT_KB = 2 * 1024 * 1024;

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
