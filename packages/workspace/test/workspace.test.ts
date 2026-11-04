import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceManager, integrationBranch, slugKey, taskBranch, workspaceRoot } from '../src/index';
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
  });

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
