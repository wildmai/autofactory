import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { focusedTestCommand } from '../src/test-scope';

describe('focused test commands for intermediate steps', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'test-scope-'));
  mkdirSync(join(cwd, 'tests/web'), { recursive: true });
  for (const path of ['tests/a.test.js', 'tests/b.test.js', 'tests/web/styles.test.ts'])
    writeFileSync(join(cwd, path), '');

  it('runs only changed Node test files and preserves the configured full command for final checks', async () => {
    expect(
      await focusedTestCommand(cwd, 'node --test tests/*.test.js', [
        'src/a.js',
        'tests/a.test.js',
        'tests/b.test.js',
      ]),
    ).toBe('node --test "./tests/a.test.js" "./tests/b.test.js"');
  });

  it('forwards selected files through the package script used by Vitest', async () => {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(await focusedTestCommand(cwd, 'npm test', ['tests/web/styles.test.ts'])).toBe(
      'npm test -- "./tests/web/styles.test.ts"',
    );
    expect(await focusedTestCommand(cwd, 'pnpm test', ['tests/web/styles.test.ts'])).toBe(
      'pnpm test "./tests/web/styles.test.ts"',
    );
  });

  it('uses Jest file selection instead of treating filenames as regex patterns', async () => {
    expect(await focusedTestCommand(cwd, 'npx jest', ['tests/a.test.js'])).toBe(
      'npx jest --runTestsByPath "./tests/a.test.js"',
    );
  });

  it('falls back when there is no changed test, the runner is unknown, or shell syntax is involved', async () => {
    for (const [command, paths] of [
      ['npm test', ['src/a.ts']],
      ['make test', ['tests/a.test.js']],
      ['node --test && echo done', ['tests/a.test.js']],
      ['node --test', ['tests/$(whoami).test.js']],
      ['node --test', ['tests/../outside.test.js']],
      ['node --test', ['tests/deleted.test.js']],
      ['node --test --test-only', ['tests/a.test.js']],
    ] as const)
      expect(await focusedTestCommand(cwd, command, [...paths])).toBeNull();
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test tests/*' } }));
    expect(await focusedTestCommand(cwd, 'npm test', ['tests/a.test.js'])).toBeNull();
  });
});
