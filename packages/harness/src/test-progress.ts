import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

/** Includes shell edits and untracked inputs, so tool names alone never invalidate testing evidence. */
export function candidateFingerprint(cwd: string): string | null {
  try {
    const git = (...args: string[]) =>
      execFileSync('git', ['--no-optional-locks', ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    const digest = createHash('sha256').update(git('rev-parse', 'HEAD^{tree}'));
    const dirty = git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
    for (const entry of dirty.split('\0').filter(Boolean)) {
      const path = entry.slice(3);
      digest.update(`\0${path}\0`);
      try {
        const absolute = join(cwd, path);
        const stat = lstatSync(absolute);
        digest.update(String(stat.mode));
        if (stat.isSymbolicLink()) digest.update(readlinkSync(absolute));
        else if (stat.isFile()) digest.update(readFileSync(absolute));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        digest.update('deleted');
      }
    }
    return digest.digest('hex');
  } catch {
    // An unavailable fingerprint cannot establish that the candidate is unchanged.
    return null;
  }
}

/** Recognize a full command inside a shell chain, keeping explicit file and case selectors focused. */
export function runsFullTest(command: string, full: string): boolean {
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
  const expected = normalize(full);
  if (!expected) return false;
  // A compound configured suite needs its complete command to match.
  if (/[;&|\n]/.test(full)) return normalize(command).includes(expected);
  return command.split(/&&|\|\||[;|\n]/).some((part) => {
    const line = normalize(part)
      .replace(/^(?:do|then)\s+/, '')
      .replace(/^(?:\w+=\S+\s+)+/, '');
    if (!line.startsWith(expected) || !/^(?:\s|[<>]|$)/.test(line.slice(expected.length))) return false;
    const args = line.slice(expected.length).split(/\s+(?:[12]?>|&&|\|)/)[0] ?? '';
    return !/(?:\.(?:test|spec)\.[\w]+\b|(?:^|\s)["']?(?:\.\/)?(?:tests?|src|apps|packages)\/\S+|--(?:test-name-pattern|testNamePattern|grep|runTestsByPath)\b|(?:^|\s)-t\s)/.test(
      args,
    );
  });
}
