// The repository's layout for a briefing: the supervisor plans from it, and every agent starts from it
// (docs/decisions/0040) instead of surveying the repository with its first turns.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectMap } from '@factory/engine';

/** The top two levels of `git ls-files` and the head of the README, or null when `cwd` is not a git checkout. */
export function projectMap(cwd: string, readmeChars = 3000): ProjectMap | null {
  try {
    const files = execFileSync('git', ['ls-files'], { cwd, maxBuffer: 50_000_000 })
      .toString()
      .split('\n')
      .filter(Boolean);
    const entries = [...new Set(files.map((f) => f.split('/').slice(0, 2).join('/')))];
    const readme = ['README.md', 'readme.md'].map((f) => join(cwd, f)).find(existsSync);
    return { entries, readme: readme ? readFileSync(readme, 'utf8').slice(0, readmeChars) : null };
  } catch {
    return null;
  }
}
