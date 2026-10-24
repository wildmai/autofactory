import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceManager } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';
import { describe, expect, it } from 'vitest';
import { allRequiredOk, pathViolations, runChecks } from '../src/index';

describe('pathViolations', () => {
  it('flags files outside allowed paths or inside forbidden ones', () => {
    expect(pathViolations(['src/a.ts', 'README.md', 'src/.env.local'], ['src/**'], ['**/.env*'])).toEqual([
      'README.md',
      'src/.env.local',
    ]);
    expect(pathViolations(['anything'], [], [])).toEqual([]);
  });
});

describe('runChecks', () => {
  it('runs configured commands and diff checks in the worktree', async () => {
    const ws = new WorkspaceManager({
      factoryHome: mkdtempSync(join(tmpdir(), 'fh-')),
      projectSlug: 'c',
      remoteUrl: bareRemote(),
      defaultBranch: 'main',
    });
    const { path } = await ws.ensureTaskWorktree('GH #1', 'be');
    writeFileSync(join(path, 'ok.txt'), 'a\nb\n');
    writeFileSync(join(path, 'deploy.yml'), 'x\n');
    await ws.commitAll(path, 'work');
    const res = await runChecks({
      cwd: path,
      baseRef: 'factory/gh-1',
      config: {
        build: null,
        test: 'test -f ok.txt',
        lint: 'echo lint-failed && exit 3',
        typecheck: null,
        max_diff_lines: 2,
        custom: [{ id: 'opt', command: 'false', required: false }],
      },
      allowedPaths: ['*.txt'],
      forbiddenPaths: [],
      logDir: mkdtempSync(join(tmpdir(), 'logs-')),
    });
    const by = Object.fromEntries(res.map((r) => [r.name, r]));
    expect(by.forbidden_paths).toMatchObject({ ok: false, detail: { violations: ['deploy.yml'] } });
    expect(by.diff_size).toMatchObject({
      ok: false,
      summary: expect.stringContaining('3 changed lines (max 2)'),
    });
    // The integration branch runs without a size limit and says so.
    const unlimited = await runChecks({
      cwd: path,
      baseRef: 'factory/gh-1',
      config: {
        build: null,
        test: null,
        lint: null,
        typecheck: null,
        max_diff_lines: Number.MAX_SAFE_INTEGER,
        custom: [],
      },
      allowedPaths: [],
      forbiddenPaths: [],
      logDir: mkdtempSync(join(tmpdir(), 'logs-')),
    });
    expect(unlimited.find((r) => r.name === 'diff_size')).toMatchObject({
      ok: true,
      summary: '3 changed lines (no limit) in 2 file(s)',
    });
    expect(by.test!.ok).toBe(true);
    expect(by.lint).toMatchObject({
      ok: false,
      detail: { exit_code: 3, tail: expect.stringContaining('lint-failed') },
    });
    expect(by['custom:opt']).toMatchObject({ ok: false, required: false });
    expect(by.build).toBeUndefined();
    expect(allRequiredOk(res)).toBe(false);
    expect(
      allRequiredOk([
        { ok: true, required: true },
        { ok: false, required: false },
      ]),
    ).toBe(true);
  });
});
