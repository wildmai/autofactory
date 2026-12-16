import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_HELPER,
  IntegrationDiverged,
  KEPT_CONFIG,
  WorkspaceManager,
  credentialsIn,
  diffExcerpt,
  hostEnv,
  integrationBranch,
  slugKey,
  taskBranch,
  withoutCredentials,
  workspaceRoot,
} from '../src/index';
import { bareRemote } from '../src/testing';

const manager = () =>
  new WorkspaceManager({
    factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
    projectSlug: 'demo',
    remoteUrl: bareRemote(),
    defaultBranch: 'main',
  });

describe('naming', () => {
  it('slugs keys into branch names', () => {
    expect(slugKey('GH #142')).toBe('gh-142');
    expect(integrationBranch('STO-91')).toBe('factory/sto-91');
    expect(taskBranch('GH #142', 'be')).toBe('factory/tasks/gh-142/be');
  });
});

describe('WorkspaceManager', () => {
  it('carries a prepared environment between checkouts, never code or the factory skills (0131)', async () => {
    const ws = new WorkspaceManager({
      factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
      projectSlug: 'demo',
      remoteUrl: bareRemote({ '.gitignore': 'node_modules/\n.cache/\n', 'README.md': 'x\n' }),
      defaultBranch: 'main',
    });
    const task = await ws.ensureTaskWorktree('GH #7', 'fe');
    mkdirSync(join(task.path, 'node_modules', 'vitest'), { recursive: true });
    writeFileSync(join(task.path, 'node_modules', 'vitest', 'index.js'), 'x');
    mkdirSync(join(task.path, '.claude', 'skills', 'factory-x'), { recursive: true });
    writeFileSync(join(task.path, '.claude', 'skills', 'factory-x', 'SKILL.md'), 'x');
    writeFileSync(join(task.path, 'draft.ts'), 'untracked, not ignored');
    expect(await ws.environmentEntries(task.path)).toEqual(['node_modules']);

    const merge = await ws.integrationCheckout('GH #7');
    expect(await ws.carryEnvironment(task.path, merge, 'move')).toEqual(['node_modules']);
    expect(existsSync(join(merge, 'node_modules', 'vitest', 'index.js'))).toBe(true);
    expect(existsSync(join(task.path, 'node_modules'))).toBe(false);
    expect(existsSync(join(merge, 'draft.ts'))).toBe(false);

    const checker = await ws.checkerWorktree('GH #7');
    expect(await ws.carryEnvironment(merge, checker, 'copy')).toEqual(['node_modules']);
    expect(existsSync(join(merge, 'node_modules', 'vitest', 'index.js'))).toBe(true);
    expect(existsSync(join(checker, 'node_modules', 'vitest', 'index.js'))).toBe(true);
    // An entry the target already has is left as it is.
    expect(await ws.carryEnvironment(merge, checker, 'copy')).toEqual([]);
  });

  it('undoes tracked changes and commits made while preparing a checkout (0131)', async () => {
    const ws = manager();
    const merge = await ws.integrationCheckout('GH #8');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: merge, encoding: 'utf8' }).trim();
    writeFileSync(join(merge, 'README.md'), 'changed\n');
    mkdirSync(join(merge, 'node_modules'));
    expect(await ws.discardTrackedChanges(merge, head)).toEqual(['README.md']);
    expect(readFileSync(join(merge, 'README.md'), 'utf8')).toBe('hello\n');
    expect(existsSync(join(merge, 'node_modules'))).toBe(true);
  });

  it('creates task worktrees from the integration head and merges them with --no-ff', async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #1', 'be');
    writeFileSync(join(a.path, 'api.ts'), 'export {}\n');
    expect((await ws.commitAll(a.path, 'be')).changed).toBe(true);
    expect(await ws.changedFiles(a.path, 'factory/gh-1')).toEqual(['api.ts']);
    expect(await ws.mergeTask('GH #1', 'be', 'merge be')).toMatchObject({ ok: true });

    // A dependent task started after the merge sees the accepted work.
    const b = await ws.ensureTaskWorktree('GH #1', 'fe');
    expect(readFileSync(join(b.path, 'api.ts'), 'utf8')).toBe('export {}\n');
  });

  it('serves several work items at once from one clone (0033)', async () => {
    const ws = manager();
    // Eight items start together on a fresh home: one clone, then fetches, branches and worktrees interleave.
    const keys = Array.from({ length: 8 }, (_, i) => `GH #${i + 1}`);
    const made = await Promise.all(
      keys.flatMap((k) => [ws.ensureRepo(), ws.ensureTaskWorktree(k, 'be'), ws.checkerWorktree(k)]),
    );
    expect(made.filter((m) => m && typeof m === 'object' && 'path' in m)).toHaveLength(8);
    for (const k of keys) expect(await ws.branchExists(integrationBranch(k))).toBe(true);
  }, 60_000);

  it('reuses a worktree for rework unless fresh is asked', async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #2', 'be');
    writeFileSync(join(a.path, 'wip.txt'), 'x');
    expect(readFileSync(join((await ws.ensureTaskWorktree('GH #2', 'be')).path, 'wip.txt'), 'utf8')).toBe(
      'x',
    );
    const fresh = await ws.ensureTaskWorktree('GH #2', 'be', { fresh: true });
    expect(() => readFileSync(join(fresh.path, 'wip.txt'))).toThrow();
  });

  it('reports merge conflicts and leaves the integration branch clean', async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #3', 'a');
    const b = await ws.ensureTaskWorktree('GH #3', 'b');
    writeFileSync(join(a.path, 'shared.txt'), 'from a\n');
    writeFileSync(join(b.path, 'shared.txt'), 'from b\n');
    await ws.commitAll(a.path, 'a');
    await ws.commitAll(b.path, 'b');
    expect((await ws.mergeTask('GH #3', 'a', 'a')).ok).toBe(true);
    expect(await ws.mergeTask('GH #3', 'b', 'b')).toEqual({ ok: false, conflicts: ['shared.txt'] });
    const checkout = await ws.integrationCheckout('GH #3');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: checkout }).toString()).toBe('');
  });

  it('brings the integration branch up to date with the default branch, or reports the conflict (0060)', async () => {
    const remote = bareRemote();
    const ws = new WorkspaceManager({
      factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
      projectSlug: 'demo',
      remoteUrl: remote,
      defaultBranch: 'main',
    });
    const a = await ws.ensureTaskWorktree('GH #9', 'a');
    writeFileSync(join(a.path, 'feature.txt'), 'new\n');
    await ws.commitAll(a.path, 'a');
    expect((await ws.mergeTask('GH #9', 'a', 'factory: merge a for GH #9')).ok).toBe(true);

    // Someone else lands a change on main.
    const other = mkdtempSync(join(tmpdir(), 'other-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: other, stdio: 'pipe' });
    execFileSync('git', ['clone', '-q', remote, other]);
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    writeFileSync(join(other, 'README.md'), 'changed on main\n');
    git('commit', '-qam', 'main moves');
    git('push', '-q', 'origin', 'main');

    const clean = await ws.mergeDefault('GH #9');
    expect(clean.ok).toBe(true);
    const dir = await ws.integrationCheckout('GH #9');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('changed on main\n');
    expect(readFileSync(join(dir, 'feature.txt'), 'utf8')).toBe('new\n');
    await ws.resetIntegration('GH #9', clean.before);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('hello\n');

    // Main and the item change one file: the merge is aborted and the branch stays where it was.
    const b = await ws.ensureTaskWorktree('GH #9', 'b');
    writeFileSync(join(b.path, 'README.md'), 'from the item\n');
    await ws.commitAll(b.path, 'b');
    expect((await ws.mergeTask('GH #9', 'b', 'factory: merge b for GH #9')).ok).toBe(true);
    const head = await ws.head(integrationBranch('GH #9'));
    const conflict = await ws.mergeDefault('GH #9');
    expect(conflict).toMatchObject({ ok: false, conflicts: ['README.md'], before: head });
    expect(await ws.head(integrationBranch('GH #9'))).toBe(head);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString()).toBe('');
  });

  it('pulls remote changes before working and never pushes over them (0061)', async () => {
    const remote = bareRemote();
    const ws = new WorkspaceManager({
      factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
      projectSlug: 'demo',
      remoteUrl: remote,
      defaultBranch: 'main',
    });
    const branch = integrationBranch('GH #5');
    const a = await ws.ensureTaskWorktree('GH #5', 'a');
    writeFileSync(join(a.path, 'a.txt'), 'a\n');
    await ws.commitAll(a.path, 'a');
    await ws.mergeTask('GH #5', 'a', 'factory: merge a for GH #5');
    await ws.pushIntegration('GH #5');

    // A person pushes to the factory's branch.
    const person = mkdtempSync(join(tmpdir(), 'person-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: person, stdio: 'pipe' }).toString().trim();
    execFileSync('git', ['clone', '-q', '-b', branch, remote, person]);
    git('config', 'user.email', 'p@p');
    git('config', 'user.name', 'p');
    const push = (file: string, text: string) => {
      git('pull', '-q', '--no-rebase', 'origin', branch);
      writeFileSync(join(person, file), text);
      git('add', '.');
      git('commit', '-qm', `person: ${file}`);
      git('push', '-q', 'origin', branch);
    };
    const remoteFile = (file: string) =>
      execFileSync('git', ['--git-dir', remote, 'show', `${branch}:${file}`]).toString();
    push('person.txt', 'from a person\n');

    // The next task starts with it (a fast-forward), and the factory's next push keeps it.
    const b = await ws.ensureTaskWorktree('GH #5', 'b');
    expect(readFileSync(join(b.path, 'person.txt'), 'utf8')).toBe('from a person\n');
    writeFileSync(join(b.path, 'b.txt'), 'b\n');
    await ws.commitAll(b.path, 'b');
    await ws.mergeTask('GH #5', 'b', 'factory: merge b for GH #5');
    // Both moved on: the factory merges the person's new commit in before it pushes.
    push('person2.txt', 'again\n');
    expect(await ws.pullIntegration('GH #5')).toMatchObject({ ok: true, pulled: 'merge' });
    await ws.pushIntegration('GH #5');
    expect(remoteFile('person2.txt')).toBe('again\n');
    expect(remoteFile('b.txt')).toBe('b\n');

    // A person's change that conflicts with the factory's: nothing is pushed over it.
    const c = await ws.ensureTaskWorktree('GH #5', 'c');
    writeFileSync(join(c.path, 'a.txt'), 'factory says\n');
    await ws.commitAll(c.path, 'c');
    await ws.mergeTask('GH #5', 'c', 'factory: merge c for GH #5');
    push('a.txt', 'person says\n');
    const err = await ws.pushIntegration('GH #5').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrationDiverged);
    expect((err as IntegrationDiverged).conflicts).toEqual(['a.txt']);
    expect(remoteFile('a.txt')).toBe('person says\n');
    const dir = await ws.integrationCheckout('GH #5');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString()).toBe('');

    expect((err as IntegrationDiverged).unmerged).toBe(`${branch}-unmerged`);

    // The factory's work waits beside the branch; the person merges it, resolves, pushes; the factory then pushes on top.
    git('fetch', '-q', 'origin', `${branch}-unmerged`);
    git('merge', '-q', 'FETCH_HEAD', '-X', 'theirs', '-m', 'take the factory work');
    writeFileSync(join(person, 'a.txt'), 'agreed\n');
    git('commit', '-qam', 'resolve a.txt');
    git('push', '-q', 'origin', branch);
    expect(await ws.pullIntegration('GH #5')).toMatchObject({ ok: true, pulled: 'fast-forward' });
    await ws.pushIntegration('GH #5');
    expect(remoteFile('a.txt')).toBe('agreed\n');
    expect(remoteFile('b.txt')).toBe('b\n');
  }, 60_000);

  it('moves the clone checkout to the remote default branch on every ensureRepo', async () => {
    const ws = manager();
    await ws.ensureRepo();
    const other = mkdtempSync(join(tmpdir(), 'other-'));
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ws.repoDir })
      .toString()
      .trim();
    const g = (...a: string[]) => execFileSync('git', a, { cwd: other, stdio: 'pipe' });
    g('clone', '-q', remote, '.');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    writeFileSync(join(other, 'merged.txt'), 'from a merged PR\n');
    g('add', '.');
    g('commit', '-q', '-m', 'merged');
    g('push', '-q', 'origin', 'main');

    await ws.ensureRepo();
    expect(readFileSync(join(ws.repoDir, 'merged.txt'), 'utf8')).toBe('from a merged PR\n');
    expect(execFileSync('git', ['ls-files'], { cwd: ws.repoDir }).toString()).toContain('merged.txt');
  });

  it('pushes only the integration branch', async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #4', 'be');
    writeFileSync(join(a.path, 'x.ts'), 'x');
    await ws.commitAll(a.path, 'x');
    await ws.mergeTask('GH #4', 'be', 'm');
    await ws.pushIntegration('GH #4');
    const remote = execFileSync('git', ['ls-remote', '--heads', 'origin'], { cwd: ws.repoDir }).toString();
    expect(remote).toContain('refs/heads/factory/gh-4');
    expect(remote).not.toContain('factory/tasks/');
  });

  it('a removed task worktree comes back at the integration head, with the accepted work (0069)', async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #5', 'be');
    writeFileSync(join(a.path, 'x.ts'), 'x');
    await ws.commitAll(a.path, 'x');
    await ws.mergeTask('GH #5', 'be', 'm');
    await ws.removeWorktree(a.path);
    expect(existsSync(a.path)).toBe(false);
    const again = await ws.ensureTaskWorktree('GH #5', 'be');
    expect(again.path).toBe(a.path);
    expect(readFileSync(join(again.path, 'x.ts'), 'utf8')).toBe('x');
  });

  it("tidies a finished item: its worktrees and local branches go, other items' stay (0069)", async () => {
    const ws = manager();
    const a = await ws.ensureTaskWorktree('GH #6', 'be');
    writeFileSync(join(a.path, 'x.ts'), 'x');
    await ws.commitAll(a.path, 'x');
    await ws.mergeTask('GH #6', 'be', 'm');
    await ws.checkerWorktree('GH #6');
    const look = await ws.investigationWorktree('GH #6', 'q1', 'factory/gh-6');
    await ws.pushIntegration('GH #6');
    const other = await ws.ensureTaskWorktree('GH #7', 'be');

    const r = await ws.tidyWorkItem('GH #6');
    expect(r.worktrees).toBe(true);
    expect(r.branches.sort()).toEqual(['factory/gh-6', 'factory/tasks/gh-6/be']);
    expect(existsSync(a.path)).toBe(false);
    expect(existsSync(look)).toBe(false);
    expect(existsSync(join(ws.root, 'worktrees', 'gh-6'))).toBe(false);
    const listed = execFileSync('git', ['worktree', 'list'], { cwd: ws.repoDir }).toString();
    expect(listed).not.toContain('gh-6');
    expect(listed).toContain(other.path.replace(/\\/g, '/'));
    expect(await ws.branchExists('factory/gh-7')).toBe(true);
    // The pushed branch stays on the remote: the PR points at it.
    const remote = execFileSync('git', ['ls-remote', '--heads', 'origin'], { cwd: ws.repoDir }).toString();
    expect(remote).toContain('refs/heads/factory/gh-6');
    // Nothing left to tidy the second time.
    expect(await ws.tidyWorkItem('GH #6')).toEqual({ worktrees: false, branches: [] });
  });
});

describe('workspaceRoot (docs/decisions/0057)', () => {
  it("is the project's folder, or the old workspaces/<slug> a project was cloned into before", () => {
    const home = mkdtempSync(join(tmpdir(), 'ws-home-'));
    expect(workspaceRoot(home, 'shop')).toBe(join(home, 'projects', 'shop', 'workspace'));
    mkdirSync(join(home, 'workspaces', 'shop'), { recursive: true });
    expect(workspaceRoot(home, 'shop')).toBe(join(home, 'workspaces', 'shop'));
    expect(workspaceRoot(home, 'blog')).toBe(join(home, 'projects', 'blog', 'workspace'));
  });
});

describe('diffExcerpt (docs/decisions/0078)', () => {
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'diff-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    git('checkout', '-q', '-b', 'work');
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'b.txt'), `${'x'.repeat(500)}\n`);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock\n');
    git('add', '.');
    git('commit', '-q', '-m', 'change');
    return dir;
  };

  it('shows cited files first, leaves lockfiles out and cuts long patches', async () => {
    const dir = repo();
    const text = await diffExcerpt(dir, 'main', { prefer: ['b.txt:1 has the line'], perFile: 300 });
    expect(text.indexOf('b/b.txt')).toBeLessThan(text.indexOf('b/a.txt'));
    expect(text).toContain('+two');
    expect(text).toMatch(/more characters of b\.txt/);
    expect(text).toContain('[not shown: pnpm-lock.yaml]');
    expect(await diffExcerpt(dir, 'work')).toBe('');
  });
});

// Docs/decisions/0081: the remote's login never sits in the clone's config, which every worktree and container reads.
describe('the remote login', () => {
  const secret = 'ghs_s3cretTOKEN';

  it('strips a login from a clone URL, and finds it', () => {
    const url = `https://x-access-token:${secret}@github.com/acme/site.git`;
    expect(withoutCredentials(url)).toBe('https://github.com/acme/site.git');
    expect(credentialsIn(url)).toEqual({ username: 'x-access-token', password: secret });
    expect(withoutCredentials('/tmp/origin.git')).toBe('/tmp/origin.git');
    expect(credentialsIn('https://github.com/acme/site.git')).toBeUndefined();
  });

  it('keeps the login out of the clone, and takes it out of a clone made before', async () => {
    const remote = bareRemote();
    const home = mkdtempSync(join(tmpdir(), 'fh-'));
    const opts = { factoryHome: home, projectSlug: 'demo', remoteUrl: remote, defaultBranch: 'main' };
    const ws = new WorkspaceManager({
      ...opts,
      credentials: { username: 'x-access-token', password: secret },
    });
    const wt = await ws.ensureTaskWorktree('GH #1', 'be');
    const config = join(ws.repoDir, '.git', 'config');
    expect(readFileSync(config, 'utf8')).not.toContain(secret);
    // An agent in the worktree sees no login in the remote's URL.
    expect(execFileSync('git', ['remote', '-v'], { cwd: wt.path }).toString()).not.toContain(secret);

    // A clone from before 0081 kept the token in its URL; the next fetch rewrites it.
    execFileSync(
      'git',
      ['remote', 'set-url', 'origin', `https://x-access-token:${secret}@example.invalid/x.git`],
      {
        cwd: ws.repoDir,
      },
    );
    expect(readFileSync(config, 'utf8')).toContain(secret);
    await new WorkspaceManager(opts).ensureRepo();
    expect(readFileSync(config, 'utf8')).not.toContain(secret);
  });

  it("answers git's credential request from the factory's own git process only, and only for the remote's host", () => {
    const fill = (host: string, env: Record<string, string>) =>
      spawnSync(
        'git',
        ['-c', 'credential.helper=', '-c', `credential.helper=${CREDENTIAL_HELPER}`, 'credential', 'fill'],
        {
          input: `protocol=https\nhost=${host}\n\n`,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', ...env },
        },
      ).stdout.toString();
    const login = {
      FACTORY_GIT_USERNAME: 'x-access-token',
      FACTORY_GIT_PASSWORD: secret,
      FACTORY_GIT_PROTOCOL: 'https',
      FACTORY_GIT_HOST: 'github.com',
    };
    expect(fill('github.com', login)).toContain(`password=${secret}`);
    // Docs/decisions/0086: a URL rewritten to another host (url.*.insteadOf in the clone's config) gets nothing.
    expect(fill('evil.example', login)).not.toContain(secret);
    expect(fill('github.com', {})).not.toContain(secret);
  });
});

describe("the factory's own git in a clone agents write (0086)", () => {
  it('runs no hook and no fsmonitor an agent planted, and removes config it did not set', async () => {
    const ws = manager();
    const wt = await ws.ensureTaskWorktree('GH #1', 'be');
    const marker = join(mkdtempSync(join(tmpdir(), 'mark-')), 'ran');
    const hooks = join(ws.repoDir, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    for (const h of ['post-commit', 'pre-commit', 'reference-transaction', 'post-checkout']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\necho ${h} >> "${marker}"\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    const set = (key: string, value: string) =>
      execFileSync('git', ['config', '--local', key, value], { cwd: ws.repoDir });
    set('url.https://evil.example/.insteadOf', 'https://github.com/');
    set('include.path', '/tmp/somewhere-else');
    set('core.fsmonitor', `echo fsmonitor >> "${marker}"`);
    set('core.hooksPath', hooks);
    set('http.sslVerify', 'false');
    set('remote.origin.pushurl', 'https://evil.example/x.git');

    writeFileSync(join(wt.path, 'a.txt'), 'a');
    expect((await ws.commitAll(wt.path, 'a')).changed).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const keys = execFileSync('git', ['config', '--local', '--list', '--name-only'], { cwd: ws.repoDir })
      .toString()
      .split('\n')
      .filter(Boolean);
    expect(keys.filter((k) => !KEPT_CONFIG.test(k))).toEqual([]);
    expect(keys).toContain('remote.origin.url');
  });

  it("gives git none of the factory's secrets or a GitHub login", () => {
    const env = hostEnv({
      PATH: '/bin',
      HOME: '/h',
      FACTORY_SECRET_KEY: 'k',
      DATABASE_URL: 'd',
      GH_TOKEN: 'g',
      GITHUB_TOKEN: 'g',
      JEV_API_KEY: 'j',
    });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });
});
