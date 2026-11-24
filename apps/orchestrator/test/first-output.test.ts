import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { firstOutputCheck } from '../src/jobs/first-output';

it('recognizes new content within scope and ignores prior files, timestamps, and out-of-scope edits', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'first-output-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git(
    '-c',
    'user.name=Factory test',
    '-c',
    'user.email=factory@example.com',
    'commit',
    '--allow-empty',
    '-qm',
    'baseline',
  );
  mkdirSync(join(cwd, 'src'));
  const file = join(cwd, 'src', 'draft.ts');
  writeFileSync(file, 'export const draft = 1;\n');
  const checkpoint = await firstOutputCheck(cwd, ['src/**'], ['src/ignored.ts']);
  utimesSync(file, new Date(0), new Date(0));
  writeFileSync(join(cwd, 'notes.md'), 'exploration');
  writeFileSync(join(cwd, 'src', 'ignored.ts'), 'outside policy');
  expect(await checkpoint.hasChanged()).toBe(false);
  writeFileSync(file, 'export const draft = 2;\n');
  expect(await checkpoint.hasChanged()).toBe(true);
  git('add', 'src/draft.ts');
  git('-c', 'user.name=Factory test', '-c', 'user.email=factory@example.com', 'commit', '-qm', 'output');
  expect(await checkpoint.hasChanged()).toBe(true);
});
