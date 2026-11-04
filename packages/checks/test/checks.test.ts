import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceManager } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';
import { describe, expect, it } from 'vitest';
import { allRequiredOk, pathViolations, roleRuleViolations, runChecks, shellParts } from '../src/index';

describe('pathViolations', () => {
  it('flags files outside allowed paths or inside forbidden ones', () => {
    expect(pathViolations(['src/a.ts', 'README.md', 'src/.env.local'], ['src/**'], ['**/.env*'])).toEqual([
      'README.md',
      'src/.env.local',
    ]);
    expect(pathViolations(['anything'], [], [])).toEqual([]);
  });

  it('reads a directory written as `dir/` or `dir` as everything under it (docs/decisions/0056)', () => {
    // GH #255: a tester allowed `tests/` failed forbidden_paths for the test file it was asked to write.
    expect(pathViolations(['tests/email-contact-footer.test.mjs'], ['tests/'], [])).toEqual([]);
    expect(pathViolations(['site/a/b.html', 'sitemap.xml'], ['site'], [])).toEqual(['sitemap.xml']);
    expect(pathViolations(['src/a.ts'], ['./src/'], [])).toEqual([]);
    expect(pathViolations(['src/a.ts', 'secrets/key.pem'], ['src/**', 'secrets/**'], ['secrets/'])).toEqual([
      'secrets/key.pem',
    ]);
    expect(pathViolations(['README.md'], ['README.md'], [])).toEqual([]);
  });
});

describe('role rules (decision 0025)', () => {
  it('splits a shell line into simple commands', () => {
    expect(shellParts("bash -lc 'cd web && FOO=1 curl -s x | head; git push'")).toEqual([
      'cd web',
      'curl -s x',
      'head',
      'git push',
    ]);
    expect(shellParts('/bin/sh -c "npm test"')).toEqual(['npm test']);
  });

  it('flags denied files and commands, matching prefixes on word boundaries', () => {
    const denies = {
      deniedPaths: ['server/**'],
      deniedCommands: [
        { command: 'git push', prefix: true },
        { command: './deploy.sh', prefix: false },
      ],
    };
    expect(
      roleRuleViolations(
        denies,
        ['web/a.html', 'server/api.ts'],
        ["bash -lc 'git status && git push origin x'", 'git pushy', './deploy.sh --prod', './deploy.sh'],
      ),
    ).toEqual({
      files: ['server/api.ts'],
      commands: ["bash -lc 'git status && git push origin x'", './deploy.sh'],
    });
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
      roleRules: {
        denies: { deniedPaths: ['*.yml'], deniedCommands: [{ command: 'curl', prefix: true }] },
        commands: ['ls', "bash -lc 'curl -s https://example.com'"],
      },
      logDir: mkdtempSync(join(tmpdir(), 'logs-')),
    });
    // A Codex run's role denies are a required check after forbidden_paths (decision 0025).
    expect(unlimited.map((r) => r.name).slice(0, 2)).toEqual(['forbidden_paths', 'role_rules']);
    expect(unlimited.find((r) => r.name === 'role_rules')).toMatchObject({
      ok: false,
      required: true,
      summary: "The role does not allow this: changed deploy.yml; ran bash -lc 'curl -s https://example.com'",
    });
    expect(by.role_rules).toBeUndefined();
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
