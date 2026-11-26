import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A bare repository with one commit on main, standing in for GitHub in tests. */
export function bareRemote(
  files: Record<string, string> = { 'README.md': 'hello\n', 'shared.txt': 'line\n' },
): string {
  const base = mkdtempSync(join(tmpdir(), 'factory-remote-'));
  const seed = join(base, 'seed');
  const bare = join(base, 'origin.git');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  git(seed, 'config', 'user.email', 't@t');
  git(seed, 'config', 'user.name', 't');
  // Keep temporary clones independent of the operator's Git line-ending settings.
  writeFileSync(join(seed, '.gitattributes'), '* text=auto eol=lf\n');
  for (const [p, c] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', join(seed, p, '..')]);
    writeFileSync(join(seed, p), c);
  }
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'init');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare]);
  return bare;
}
