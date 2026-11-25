import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathViolations } from '@factory/checks';
import type { RunRequest } from '@factory/harness';

export const FIRST_OUTPUT_MS = 12 * 60_000;
const git = promisify(execFile);

async function content(path: string): Promise<string> {
  const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!stat) return 'deleted';
  if (stat.isSymbolicLink()) return `link:${await readlink(path)}`;
  if (!stat.isFile()) return 'non-file';
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `${stat.mode}:${digest.digest('hex')}`;
}

/** A tool call or a change left by an earlier attempt does not establish the current attempt's first output. */
export async function firstOutputCheck(
  cwd: string,
  allowed: string[],
  forbidden: string[],
  afterMs = FIRST_OUTPUT_MS,
): Promise<NonNullable<RunRequest['firstOutput']>> {
  const readGit = async (...args: string[]) =>
    (await git('git', ['--no-optional-locks', ...args], { cwd, timeout: 10_000 })).stdout;
  const inScope = (path: string) => !pathViolations([path], allowed, forbidden).length;
  const dirty = async () =>
    (await readGit('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'))
      .split('\0')
      .filter(Boolean)
      .map((entry) => entry.slice(3))
      .filter(inScope);
  const [head, changed] = await Promise.all([readGit('rev-parse', 'HEAD'), dirty()]);
  const initial = new Map<string, string>();
  for (const path of changed) initial.set(path, await content(join(cwd, path)));
  return {
    afterMs,
    async hasChanged() {
      const commits = await readGit('diff', '--name-only', '--no-renames', '-z', head.trim(), 'HEAD');
      if (commits.split('\0').filter(Boolean).some(inScope)) return true;
      for (const path of await dirty()) {
        if (!initial.has(path) || initial.get(path) !== (await content(join(cwd, path)))) return true;
      }
      return false;
    },
  };
}
