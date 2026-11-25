// Section 14 "Containers (M6)": with `workspace: container` the CLI runs inside the factory-runner image. The
// worktree, the run directory and the repository's git directory are mounted at the same paths, so the CLI argv
// is unchanged; the root filesystem is read-only and egress goes through the allowlist proxy's network.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';

export type ContainerOptions = {
  /** Image with the pinned CLIs, e.g. factory-runner:2.1.309 (docker/factory-runner/Dockerfile). */
  image: string;
  /** Network whose only way out is the egress proxy (docker/egress). */
  network: string;
  /** HTTP(S) proxy URL inside that network; the CLIs and package managers honor HTTPS_PROXY. */
  proxy?: string;
  /** docker or podman. */
  runtime?: string;
};

/** The common git dir a linked worktree points at (`<repo>/.git`), or null for a plain checkout. */
export function worktreeGitDir(cwd: string): string | null {
  const dotGit = join(cwd, '.git');
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return null;
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
  if (!m) return null;
  const gitdir = m[1]!.trim();
  const i = gitdir.replaceAll('\\', '/').lastIndexOf('/worktrees/');
  return normalize(i >= 0 ? gitdir.slice(0, i) : gitdir);
}

/**
 * Wraps one CLI invocation in `docker run`. Environment values never appear in argv: each variable is passed
 * by name (`-e NAME`) and read by the runtime from its own environment, which is the child env.
 */
export function containerCommand(
  o: ContainerOptions,
  a: {
    bin: string;
    argv: string[];
    cwd: string;
    runDir: string;
    env: Record<string, string>;
    mounts?: string[];
    readOnlyMounts?: string[];
  },
): { bin: string; argv: string[]; env: Record<string, string> } {
  const mounts = [a.cwd, a.runDir, worktreeGitDir(a.cwd), ...(a.mounts ?? [])].filter(
    (p): p is string => p !== null,
  );
  const env: Record<string, string> = { ...a.env, HOME: '/tmp/home' };
  if (o.proxy)
    Object.assign(env, { HTTPS_PROXY: o.proxy, HTTP_PROXY: o.proxy, NO_PROXY: 'localhost,127.0.0.1' });
  // PATH comes from the image, not the host.
  const names = Object.keys(env).filter((k) => k !== 'PATH');
  return {
    bin: o.runtime ?? 'docker',
    argv: [
      'run',
      '--rm',
      '-i',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,exec,size=1g',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--network',
      o.network,
      // The worktree belongs to the orchestrator's user; the agent writes as that user, never as root.
      ...(process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
      ...[...new Set(mounts)].flatMap((m) => ['-v', `${m}:${m}`]),
      ...[...new Set(a.readOnlyMounts ?? [])].flatMap((m) => ['-v', `${m}:${m}:ro`]),
      '-w',
      a.cwd,
      ...names.flatMap((k) => ['-e', k]),
      o.image,
      basename(a.bin),
      ...a.argv,
    ],
    env: { ...env, PATH: process.env.PATH ?? '/usr/bin:/bin' },
  };
}
