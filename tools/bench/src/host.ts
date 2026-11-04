// Where a benchmark task's issue, comments, pull request and branches live (docs/decisions/0047): the in-process
// fake tracker with a bare git remote, or a real GitHub repository through `gh` and git with the operator's token.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FakeTracker, isFactoryComment } from '@factory/trackers';
import { integrationBranch, slugKey } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';

/** The trigger label of a benchmark on GitHub: never `factory`, so the bench leaves the repository's real work alone. */
export const BENCH_LABEL = 'factory-bench';

export type BenchIssue = { externalId: string; externalKey: string; url: string };

export interface BenchHost {
  readonly kind: 'fake' | 'github';
  /** The project config's bindings: the repository, and a clone URL for the fake. */
  bindings(): Record<string, unknown>;
  /** The token the factory's GitHub binding is created with. */
  bindingToken(): string;
  /** The in-process tracker the factory uses; null means the factory talks to GitHub itself. */
  fakeTracker(): FakeTracker | null;
  openIssue(title: string, body: string): Promise<BenchIssue>;
  /** A comment as the person; on GitHub the token's own login, which counts as a person without the factory marker (0011). */
  comment(issue: BenchIssue, body: string): Promise<void>;
  /** Comments the factory posted on the issue. */
  factoryComments(issue: BenchIssue): Promise<string[]>;
  prUrl(issue: BenchIssue): Promise<string | null>;
  /** Runs git against the remote (ls-remote, clone): the token is passed to that command only. */
  git(args: string[], cwd?: string): string;
  /** The URL git clones from. */
  remote(): string;
  /** Closes what the task left open. With `keep`, only takes the trigger label off, so the next task does not see it. */
  cleanup(issue: BenchIssue | null, keep: boolean): Promise<string[]>;
  /** Docs/decisions/0053: the default branch holds exactly `files` afterwards, as one fresh commit (sandbox only). */
  resetMain(files: Record<string, string>): void;
  /** Docs/decisions/0053: pushes `files` on top of the default branch as one commit, as a person would. */
  pushFiles(files: Record<string, string>, message: string): void;
  /** Docs/decisions/0053: a comment in the pull request's conversation, as the person. */
  prComment(issue: BenchIssue, body: string): Promise<void>;
  /** Docs/decisions/0053: the person merges or closes the pull request. */
  prFinish(issue: BenchIssue, how: 'merge' | 'close'): Promise<void>;
}

const BENCH_AUTHOR = ['-c', 'user.name=autofactory bench', '-c', 'user.email=bench@autofactory.invalid'];

/** Commits `files` to the default branch of `host`'s remote: a fresh history with `fresh`, otherwise on top. */
function commitFiles(host: BenchHost, files: Record<string, string>, message: string, fresh: boolean): void {
  const dir = mkdtempSync(join(tmpdir(), 'bench-push-'));
  try {
    if (fresh) host.git(['init', '-q', '-b', 'main', dir]);
    else host.git(['clone', '-q', '--depth', '1', host.remote(), dir]);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    host.git(['add', '-A'], dir);
    host.git([...BENCH_AUTHOR, 'commit', '-q', '-m', message], dir);
    host.git(['push', '-q', ...(fresh ? ['--force'] : []), host.remote(), 'HEAD:refs/heads/main'], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plainGit = (args: string[], cwd?: string) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export class FakeHost implements BenchHost {
  readonly kind = 'fake' as const;
  readonly tracker = new FakeTracker();
  private readonly path: string;
  constructor(
    files: Record<string, string>,
    private readonly taskId: string,
  ) {
    this.tracker.writers.add('alice');
    this.path = bareRemote(files);
  }
  bindings() {
    return { github: { owner: 'bench', repo: this.taskId }, repo_url: this.path };
  }
  bindingToken() {
    return 'bench-token';
  }
  fakeTracker() {
    return this.tracker;
  }
  async openIssue(title: string, body: string): Promise<BenchIssue> {
    const i = this.tracker.openIssue({ title, body, labels: ['factory'], author: 'alice' });
    return { externalId: i.externalId, externalKey: i.externalKey, url: i.url };
  }
  async comment(issue: BenchIssue, body: string) {
    this.tracker.comment(issue.externalId, body, 'alice');
  }
  async factoryComments(issue: BenchIssue) {
    return this.tracker
      .commentsOn(issue.externalId)
      .filter((c) => c.author === this.tracker.botLogin)
      .map((c) => c.body);
  }
  async prUrl() {
    return [...this.tracker.prs.values()][0]?.url ?? null;
  }
  git(args: string[], cwd?: string) {
    return plainGit(args, cwd);
  }
  remote() {
    return this.path;
  }
  async cleanup() {
    rmSync(join(this.path, '..'), { recursive: true, force: true });
    return [];
  }
  resetMain(files: Record<string, string>) {
    commitFiles(this, files, 'Start the benchmark task', true);
  }
  pushFiles(files: Record<string, string>, message: string) {
    commitFiles(this, files, message, false);
  }
  async prComment() {
    throw new Error('bench: comments on a pull request need --github');
  }
  async prFinish(_issue: BenchIssue, how: 'merge' | 'close') {
    const pr = [...this.tracker.prs.values()][0];
    if (!pr) throw new Error('bench: no pull request to finish');
    if (how === 'merge') Object.assign(pr, { merged: true, mergedBy: 'alice' });
    else pr.closed = true;
  }
}

export type GithubTarget = { owner: string; repo: string; token: string };

export class GithubHost implements BenchHost {
  readonly kind = 'github' as const;
  constructor(private readonly t: GithubTarget) {}
  get slug() {
    return `${this.t.owner}/${this.t.repo}`;
  }
  bindings() {
    return { github: { owner: this.t.owner, repo: this.t.repo } };
  }
  bindingToken() {
    return this.t.token;
  }
  fakeTracker() {
    return null;
  }
  gh(args: string[], input?: string): string {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GH_TOKEN: this.t.token,
        GH_PROMPT_DISABLED: '1',
      },
      timeout: 60_000,
    });
  }
  ghJson<T>(args: string[]): T {
    return JSON.parse(this.gh(args)) as T;
  }
  async openIssue(title: string, body: string): Promise<BenchIssue> {
    const created = this.ghJson<{ number: number; html_url: string }>([
      'api',
      `repos/${this.slug}/issues`,
      '-f',
      `title=${title}`,
      '-f',
      `body=${body}`,
      '-f',
      `labels[]=${BENCH_LABEL}`,
    ]);
    return {
      externalId: String(created.number),
      externalKey: `GH #${created.number}`,
      url: created.html_url,
    };
  }
  async comment(issue: BenchIssue, body: string) {
    this.gh(['api', `repos/${this.slug}/issues/${issue.externalId}/comments`, '-f', `body=${body}`]);
  }
  async factoryComments(issue: BenchIssue) {
    const comments = this.ghJson<Array<{ body: string }>>([
      'api',
      '--paginate',
      '--slurp',
      `repos/${this.slug}/issues/${issue.externalId}/comments?per_page=100`,
    ]).flat();
    return comments.map((c) => c.body).filter(isFactoryComment);
  }
  private prs(issue: BenchIssue, state: 'open' | 'all') {
    return this.ghJson<Array<{ number: number; url: string }>>([
      'pr',
      'list',
      '-R',
      this.slug,
      '--head',
      integrationBranch(issue.externalKey),
      '--state',
      state,
      '--json',
      'number,url',
    ]);
  }
  async prUrl(issue: BenchIssue) {
    return this.prs(issue, 'all')[0]?.url ?? null;
  }
  git(args: string[], cwd?: string) {
    return execFileSync(
      'git',
      [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!f() { echo username=x-access-token; echo "password=$BENCH_GIT_TOKEN"; }; f',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', BENCH_GIT_TOKEN: this.t.token },
      },
    );
  }
  remote() {
    return `https://github.com/${this.slug}.git`;
  }
  /** Branches the factory pushed for this issue: its integration branch and its task branches. */
  branches(issue: BenchIssue): string[] {
    const key = slugKey(issue.externalKey);
    return this.git(['ls-remote', '--heads', this.remote()])
      .split('\n')
      .map((l) => l.split('\trefs/heads/')[1])
      .filter((b): b is string => Boolean(b))
      .filter((b) => b === `factory/${key}` || b.startsWith(`factory/tasks/${key}/`));
  }
  async cleanup(issue: BenchIssue | null, keep: boolean): Promise<string[]> {
    if (!issue) return [];
    const done: string[] = [];
    const n = issue.externalId;
    const subs = this.ghJson<Array<{ number: number; state: string }>>([
      'api',
      `repos/${this.slug}/issues/${n}/sub_issues?per_page=100`,
    ]);
    const issues = [n, ...subs.map((s) => String(s.number))];
    const attempt = (what: string, fn: () => unknown) => {
      try {
        fn();
        done.push(what);
      } catch (err) {
        done.push(
          `${what} failed: ${
            String((err as { stderr?: string }).stderr ?? err)
              .trim()
              .split('\n')[0]
          }`,
        );
      }
    };
    attempt(`removed ${BENCH_LABEL} from #${n}`, () =>
      this.gh(['issue', 'edit', n, '-R', this.slug, '--remove-label', BENCH_LABEL]),
    );
    if (keep) return done;
    for (const pr of this.prs(issue, 'open'))
      attempt(`closed PR #${pr.number}`, () =>
        this.gh([
          'pr',
          'close',
          String(pr.number),
          '-R',
          this.slug,
          '--comment',
          'Closed by the autofactory benchmark.',
        ]),
      );
    for (const i of issues)
      attempt(`closed #${i}`, () =>
        this.gh(['issue', 'close', i, '-R', this.slug, '--reason', 'not planned']),
      );
    const branches = this.branches(issue);
    if (branches.length)
      attempt(`deleted ${branches.join(', ')}`, () =>
        this.git(['push', '-q', this.remote(), ...branches.map((b) => `:refs/heads/${b}`)]),
      );
    return done;
  }
  resetMain(files: Record<string, string>) {
    if (!this.t.repo.includes('sandbox'))
      throw new Error(`bench: refusing to reset ${this.slug}: only a repository named *sandbox* is reset`);
    commitFiles(this, files, 'Start the benchmark task', true);
  }
  pushFiles(files: Record<string, string>, message: string) {
    if (!this.t.repo.includes('sandbox'))
      throw new Error(
        `bench: refusing to push to ${this.slug}: only a repository named *sandbox* is changed`,
      );
    commitFiles(this, files, message, false);
  }
  private openPr(issue: BenchIssue): number {
    const pr = this.prs(issue, 'open')[0];
    if (!pr) throw new Error(`bench: no open pull request for ${issue.externalKey}`);
    return pr.number;
  }
  async prComment(issue: BenchIssue, body: string) {
    this.gh(['api', `repos/${this.slug}/issues/${this.openPr(issue)}/comments`, '-f', `body=${body}`]);
  }
  async prFinish(issue: BenchIssue, how: 'merge' | 'close') {
    const n = String(this.openPr(issue));
    if (how === 'merge' && !this.t.repo.includes('sandbox'))
      throw new Error(
        `bench: refusing to merge into ${this.slug}: only a repository named *sandbox* is merged into`,
      );
    this.gh(
      how === 'merge' ? ['pr', 'merge', n, '-R', this.slug, '--squash'] : ['pr', 'close', n, '-R', this.slug],
    );
  }
  /** Reasons the bench must not run here: issues the factory would pick up, or a default branch the tasks do not start from. */
  preflight(ref: string | null): string[] {
    const problems: string[] = [];
    const login = this.gh(['api', 'user', '--jq', '.login']).trim();
    const perm = this.ghJson<{ permissions?: { push?: boolean } }>(['api', `repos/${this.slug}`]);
    if (!perm.permissions?.push) problems.push(`${login} cannot push to ${this.slug}`);
    const open = (args: string[]) =>
      this.ghJson<Array<{ number: number; title: string }>>([
        'issue',
        'list',
        '-R',
        this.slug,
        '--state',
        'open',
        '--json',
        'number,title',
        ...args,
      ]);
    // The factory also takes issues assigned to its own login (section 7.1); the bench runs as that login.
    for (const i of open(['--assignee', '@me']))
      problems.push(
        `#${i.number} "${i.title}" is assigned to ${login}: the bench's factory would work on it`,
      );
    for (const i of open(['--label', BENCH_LABEL]))
      problems.push(
        `#${i.number} "${i.title}" is open with ${BENCH_LABEL}: a run left it; close it or remove the label`,
      );
    if (ref) {
      const head = this.gh(['api', `repos/${this.slug}/commits/HEAD`, '--jq', '.sha']).trim();
      if (head !== ref)
        problems.push(
          `the default branch is at ${head.slice(0, 7)}, the tasks start from ${ref.slice(0, 7)}: the hidden tests are pinned to that commit`,
        );
    }
    return problems;
  }
}

/** `owner/repo` of a github.com clone URL, or null. */
export function githubSlug(url: string): string | null {
  return url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1] ?? null;
}
