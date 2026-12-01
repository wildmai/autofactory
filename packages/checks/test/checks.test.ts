import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceManager } from '@factory/workspace';
import { bareRemote } from '@factory/workspace/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  allRequiredOk,
  pathViolations,
  roleRuleViolations,
  runChecks,
  runCommandCheck,
  shellParts,
} from '../src/index';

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
  it('fails a test command that exits successfully after discovering zero tests', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'checks-no-tests-'));
    const result = await runCommandCheck(
      { name: 'test', command: 'node --test', required: true },
      { cwd, logDir: cwd },
    );
    expect(result).toMatchObject({ ok: false, required: true, detail: { exit_code: 0, status: 'no_tests' } });
    expect(result.summary).toContain('ran zero tests');
  });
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
        custom: [{ id: 'opt', command: 'false', required: false }],
      },
      allowedPaths: ['*.txt'],
      forbiddenPaths: [],
      logDir: mkdtempSync(join(tmpdir(), 'logs-')),
    });
    const by = Object.fromEntries(res.map((r) => [r.name, r]));
    expect(by.forbidden_paths).toMatchObject({ ok: false, detail: { violations: ['deploy.yml'] } });
    // Docs/decisions/0066: there is no change-size check, however large the change.
    expect(by.diff_size).toBeUndefined();
    const unlimited = await runChecks({
      cwd: path,
      baseRef: 'factory/gh-1',
      config: {
        build: null,
        test: null,
        lint: null,
        typecheck: null,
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
    expect(unlimited.map((r) => r.name as string)).not.toContain('diff_size');
    // Docs/decisions/0074: lint runs before test and failed, so test and the custom check are not run.
    expect(by.test).toMatchObject({ ok: false, required: false, detail: { skipped: true } });
    expect(by.lint).toMatchObject({
      ok: false,
      detail: { exit_code: 3, tail: expect.stringContaining('lint-failed') },
    });
    expect(by['custom:opt']).toMatchObject({ ok: false, required: false, detail: { skipped: true } });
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

describe('check cache and first failure (docs/decisions/0074)', () => {
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'checks-cache-'));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    return { dir, git };
  };
  const memory = () => {
    const m = new Map<string, string>();
    return {
      m,
      cache: {
        get: async (t: string, c: string) => (m.has(`${t}|${c}`) ? { summary: m.get(`${t}|${c}`)! } : null),
        put: async (t: string, c: string, s: string) => void m.set(`${t}|${c}`, s),
      },
    };
  };
  const input = (cwd: string, config: object, extra: object = {}) => ({
    cwd,
    baseRef: 'HEAD',
    config: { custom: [], ...config },
    allowedPaths: [],
    forbiddenPaths: [],
    logDir: mkdtempSync(join(tmpdir(), 'logs-')),
    ...extra,
  });

  it('reuses a pass on the same clean tree, and never a dirty one', async () => {
    const { dir } = repo();
    const { m, cache } = memory();
    const marker = join(dir, '..', `ran-${Date.now()}`);
    const config = {
      test: `node -e "require('node:fs').appendFileSync(process.argv[1], 'x\\n')" "${marker}"`,
    };
    expect((await runChecks(input(dir, config, { cache }))).find((c) => c.name === 'test')?.ok).toBe(true);
    const again = (await runChecks(input(dir, config, { cache }))).find((c) => c.name === 'test')!;
    expect(again.summary).toContain('cached');
    expect(require('node:fs').readFileSync(marker, 'utf8')).toBe('x\n');
    writeFileSync(join(dir, 'b.txt'), 'untracked\n');
    const dirty = (await runChecks(input(dir, config, { cache }))).find((c) => c.name === 'test')!;
    expect(dirty.summary).not.toContain('cached');
    expect(m.size).toBe(1);
  });

  it('stops after the first required failure; the rest are not run and not failures', async () => {
    const { dir } = repo();
    const res = await runChecks(input(dir, { build: 'exit 3', lint: 'true', test: 'true' }));
    const byName = Object.fromEntries(res.map((c) => [c.name, c]));
    expect(byName.build).toMatchObject({ ok: false, required: true });
    expect(byName.lint).toMatchObject({ ok: false, required: false, detail: { skipped: true } });
    expect(byName.test!.summary).toBe('true not run: build failed first');
    expect(allRequiredOk(res)).toBe(false);
  });

  it('invalidates a passing result when the execution environment or command changes', async () => {
    const { dir } = repo();
    const { cache } = memory();
    const config = { test: `node -e "process.exit(process.env.CHECK_INPUT === 'pass' ? 0 : 1)"` };
    const env = { PATH: process.env.PATH!, CHECK_INPUT: 'pass' };
    expect((await runChecks(input(dir, config, { cache, env }))).at(-1)?.ok).toBe(true);
    const failed = await runChecks(input(dir, config, { cache, env: { ...env, CHECK_INPUT: 'fail' } }));
    expect(failed.at(-1)).toMatchObject({ ok: false, detail: { exit_code: 1 } });
    const changed = await runChecks(input(dir, { test: 'node -e "process.exit(2)"' }, { cache, env }));
    expect(changed.at(-1)).toMatchObject({ ok: false, detail: { exit_code: 2 } });
  });

  it('does not cache a check that changes the candidate while running', async () => {
    const { dir } = repo();
    const { m, cache } = memory();
    await runChecks(
      input(dir, { test: `node -e "require('fs').writeFileSync('a.txt', 'changed')"` }, { cache }),
    );
    expect(m.size).toBe(0);
  });

  it('does not reuse a later check when an earlier command changed its inputs', async () => {
    const { dir } = repo();
    const { cache } = memory();
    const test = `node -e "process.exit(require('fs').readFileSync('a.txt', 'utf8') === 'a\\n' ? 0 : 1)"`;
    expect((await runChecks(input(dir, { test }, { cache }))).at(-1)?.ok).toBe(true);
    const result = await runChecks(
      input(
        dir,
        {
          build: `node -e "require('fs').writeFileSync('a.txt', 'changed')"`,
          test,
        },
        { cache },
      ),
    );
    expect(result.at(-1)).toMatchObject({ ok: false, detail: { exit_code: 1 } });
  });

  it('narrows intermediate test steps and keeps the final suite as an independent command', async () => {
    const { dir, git } = repo();
    const { m, cache } = memory();
    writeFileSync(join(dir, 'example.test.js'), '');
    git('add', '.');
    git('commit', '-qm', 'add test');
    const config = { test: 'node --test *.test.js' };
    const focused = await runChecks({
      ...input(dir, config, { cache }),
      baseRef: 'HEAD~1',
      testScope: { required: true },
    });
    expect(focused.at(-1)).toMatchObject({
      ok: true,
      detail: { scope: 'focused', command: 'node --test "./example.test.js"' },
    });
    const full = await runChecks(input(dir, config, { cache }));
    expect(full.at(-1)).toMatchObject({ ok: true, detail: { scope: 'full' } });
    expect(full.at(-1)?.detail?.cached).not.toBe(true);
    expect(m.size).toBe(2);
    expect((await runChecks(input(dir, config, { cache }))).at(-1)?.detail?.cached).toBe(true);
  });

  it('an optional check fails without stopping the rest', async () => {
    const { dir } = repo();
    const res = await runChecks(
      input(
        dir,
        { test: 'exit 1', custom: [{ id: 'x', command: 'exit 0', required: true }] },
        { optional: ['test'] },
      ),
    );
    expect(res.find((c) => c.name === 'test')).toMatchObject({ ok: false, required: false });
    expect(res.find((c) => c.name === 'custom:x')).toMatchObject({ ok: true });
  });

  it('runs commands with only the environment it is given', async () => {
    const { dir } = repo();
    vi.stubEnv('FACTORY_TEST_SECRET', 'leak');
    try {
      const res = await runChecks(
        input(
          dir,
          { test: 'node -e "process.exit(process.env.FACTORY_TEST_SECRET ? 1 : 0)"' },
          { env: { PATH: process.env.PATH! } },
        ),
      );
      expect(res.find((c) => c.name === 'test')?.ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
